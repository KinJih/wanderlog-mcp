import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import type { PlaceRefMatch } from "../resolvers/place-ref.js";
import type { TripPlan } from "../types.js";
import {
  NOTE_REF_HINT,
  blockLabel,
  findBlockCandidates,
  parseNoteRef,
  pickUniqueBlock,
  sectionLabel,
} from "./block-ref.js";
import { submitOp } from "./shared.js";

export const moveBlockInputSchema = z
  .object({
    trip_key: z.string().min(1).describe("The trip containing the block."),
    block: z
      .string()
      .min(1)
      .describe(
        `Reference to the block to move: a place or reservation, using the same names, role keywords, day filters, and ordinal prefixes as wanderlog_remove_place, or a note. ${NOTE_REF_HINT}`,
      ),
    position: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        "Move to this 1-based position in the section's complete displayed block order, including notes and checklists.",
      ),
    before: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Move immediately before this place, reservation, or note ("note: …") in the same section. Checklists are not valid targets.',
      ),
    after: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Move immediately after this place, reservation, or note ("note: …") in the same section. Checklists are not valid targets.',
      ),
  })
  .refine(
    (args) =>
      [args.position, args.before, args.after].filter((value) => value !== undefined).length === 1,
    {
      message: "Provide exactly one of position, before, or after.",
    },
  );

export const moveBlockDescription = `
Moves an existing place, reservation, or note block to another position within its current
Wanderlog section without deleting or recreating it. The original block ID, notes, images, times,
booking details, and other metadata are preserved.

Select a place or reservation using the same natural-language references as
wanderlog_remove_place, including day filters and ordinal prefixes. Select a note with "note:"
followed by part of its text, e.g. "note: Walk to the museum". Choose exactly one destination:
  - position: a 1-based position in the section's complete displayed block order
  - before: another place, reservation, or note in the same section
  - after: another place, reservation, or note in the same section

Positions count all displayed blocks, including notes and checklists. Checklists cannot be moved
or used as before/after targets. When a note's text matches notes on several days, the one in
the same section as the before/after target is used.
Cross-section moves are not supported; do not emulate them by removing and re-adding the block,
which discards its ID, notes, times, and booking details. If a reference is ambiguous, nothing is
changed and the tool returns candidates for a more specific retry.
`.trim();

type Args = z.infer<typeof moveBlockInputSchema>;

type MoveOutcome = {
  moved: boolean;
  blockName: string;
  sectionLabel: string;
  tripTitle: string;
  fromPosition: number;
  toPosition: number;
};

export async function moveBlock(
  ctx: AppContext,
  args: Args,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  try {
    // The MCP SDK unwraps refined Zod objects before protocol validation.
    const parsed = moveBlockInputSchema.safeParse(args);
    if (!parsed.success) {
      throw new WanderlogValidationError(
        parsed.error.issues[0]?.message ?? "Invalid move destination.",
      );
    }

    const outcome = await submitOp(ctx, parsed.data.trip_key, async (entry, submit) => {
      const prepared = buildMove(entry.snapshot, parsed.data);
      if (prepared.ops.length === 0) {
        return prepared.afterApply(entry.snapshot);
      }

      await submit(prepared.ops);
      try {
        return prepared.afterApply(entry.snapshot);
      } catch (err) {
        ctx.tripCache.invalidate(parsed.data.trip_key);
        throw err;
      }
    });

    const text = outcome.moved
      ? `Moved ${outcome.blockName} from position ${outcome.fromPosition} to position ${outcome.toPosition} in ${outcome.sectionLabel} of "${outcome.tripTitle}".`
      : `${outcome.blockName} is already at position ${outcome.toPosition} in ${outcome.sectionLabel} of "${outcome.tripTitle}". No changes made.`;
    return { content: [{ type: "text", text }] };
  } catch (err) {
    const msg =
      err instanceof WanderlogError
        ? err.toUserMessage()
        : `Unexpected error: ${(err as Error).message}`;
    return { content: [{ type: "text", text: msg }], isError: true };
  }
}

function buildMove(
  trip: TripPlan,
  args: Args,
): {
  ops: Json0Op[];
  afterApply: (snapshot: TripPlan) => MoveOutcome;
} {
  const { source, target, relation } = resolveMoveRefs(trip, args);
  const sourceIndex = source.blockIndex;
  let destinationIndex: number;

  if (target === undefined) {
    const position = args.position!;
    if (position > source.section.blocks.length) {
      throw new WanderlogValidationError(
        `Position ${position} is outside ${sectionLabel(source.section)}, which has ${source.section.blocks.length} blocks.`,
        `Use a position from 1 to ${source.section.blocks.length}, or use before/after with another block in the section.`,
      );
    }
    destinationIndex = position - 1;
  } else {
    if (target.sectionIndex !== source.sectionIndex) {
      throw new WanderlogValidationError(
        `Cannot move ${blockLabel(source.block)} ${relation} ${blockLabel(target.block)} because they are in different sections.`,
        "Cross-section moves are not supported. Choose a target in the same day or section.",
      );
    }
    if (target.block.id === source.block.id) {
      throw new WanderlogValidationError(
        `Cannot move ${blockLabel(source.block)} ${relation} itself.`,
      );
    }

    const targetIndex = target.blockIndex;
    if (relation === "before") {
      destinationIndex = targetIndex < sourceIndex ? targetIndex : targetIndex - 1;
    } else {
      destinationIndex = targetIndex < sourceIndex ? targetIndex + 1 : targetIndex;
    }
  }

  const originalBlock = structuredClone(source.block);
  const outcome: MoveOutcome = {
    moved: destinationIndex !== sourceIndex,
    blockName: blockLabel(source.block),
    sectionLabel: sectionLabel(source.section),
    tripTitle: trip.title,
    fromPosition: sourceIndex + 1,
    toPosition: destinationIndex + 1,
  };
  const ops: Json0Op[] =
    destinationIndex === sourceIndex
      ? []
      : [
          {
            p: ["itinerary", "sections", source.sectionIndex, "blocks", sourceIndex],
            lm: destinationIndex,
          },
        ];

  return {
    ops,
    afterApply: (snapshot) => {
      const section = snapshot.itinerary.sections.find(
        (candidate) => candidate.id === source.section.id,
      );
      const blocks = section?.blocks ?? [];
      const movedIndex = blocks.findIndex((block) => block.id === originalBlock.id);
      const movedBlock = blocks[movedIndex];
      const atDestination = target
        ? blocks[movedIndex + (relation === "before" ? 1 : -1)]?.id === target.block.id
        : movedIndex === destinationIndex;
      if (!movedBlock || !atDestination || !isDeepStrictEqual(movedBlock, originalBlock)) {
        throw new WanderlogError(
          `The move was accepted but could not be verified. It may have been applied; refresh "${trip.title}" before retrying.`,
          "move_verification_failed",
          "Use wanderlog_get_trip to inspect the current itinerary order before making another move.",
        );
      }
      return { ...outcome, toPosition: movedIndex + 1 };
    },
  };
}

function resolveMoveRefs(
  trip: TripPlan,
  args: Args,
): { source: PlaceRefMatch; target?: PlaceRefMatch; relation?: "before" | "after" } {
  let sourceCandidates = findBlockCandidates(trip, args.block);
  if (args.position !== undefined) {
    return { source: pickUniqueBlock(trip, args.block, "block", sourceCandidates) };
  }

  const relation = args.before !== undefined ? "before" : "after";
  const targetRef = args.before ?? args.after!;
  let targetCandidates = findBlockCandidates(trip, targetRef);
  // A note's wording often repeats across days ("Walk back to the hotel"), so
  // a note reference is narrowed to the section of a uniquely resolved partner.
  if (parseNoteRef(args.block) !== null && targetCandidates.length === 1) {
    const narrowed = findBlockCandidates(trip, args.block, targetCandidates[0]!.section.id);
    if (narrowed.length > 0) sourceCandidates = narrowed;
  }
  if (parseNoteRef(targetRef) !== null && sourceCandidates.length === 1) {
    const narrowed = findBlockCandidates(trip, targetRef, sourceCandidates[0]!.section.id);
    if (narrowed.length > 0) targetCandidates = narrowed;
  }
  return {
    source: pickUniqueBlock(trip, args.block, "block", sourceCandidates),
    target: pickUniqueBlock(trip, targetRef, `${relation} target`, targetCandidates),
    relation,
  };
}

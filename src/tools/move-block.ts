import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import type { PlaceRefMatch } from "../resolvers/place-ref.js";
import { resolveListedDay } from "../resolvers/day.js";
import { findBlocksById } from "./bookings-shared.js";
import { saveBackup } from "./trip-backup.js";
import type { NoteBlock, TripPlan } from "../types.js";
import {
  NOTE_REF_HINT,
  blockLabel,
  findBlockCandidates,
  parseNoteRef,
  pickUniqueBlock,
  sectionLabel,
  positionIndex,
  resolveAnchor,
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
    source_day: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "For a cross-day note move, identify the original day if the same text occurs more than once.",
      ),
    target_day: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "Move a standalone note to another day by date or day number. Defaults to the end of that day.",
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
        'Move immediately before this place, reservation, or note ("note: …") in the destination section. Checklists are not valid targets.',
      ),
    after: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Move immediately after this place, reservation, or note ("note: …") in the destination section. Checklists are not valid targets.',
      ),
  })
  .refine(
    (args) => {
      const count = [args.position, args.before, args.after].filter(
        (value) => value !== undefined,
      ).length;
      return args.target_day
        ? count <= 1 && !!parseNoteRef(args.block)
        : !args.source_day && count === 1;
    },
    {
      message:
        "Provide exactly one of position, before, or after. For a note with target_day, use at most one. source_day requires target_day.",
    },
  );

export const moveBlockDescription = `
Reorders places, reservations and notes within a section. Standalone notes can also move
between itinerary days. The original block ID, notes, images, times,
booking details, and other metadata are preserved.

Select a place or reservation using the same natural-language references as
wanderlog_remove_place, including day filters and ordinal prefixes. Select a note with "note:"
followed by part of its text, e.g. "note: Walk to the museum". Within a section, choose exactly one destination:
  - position: a 1-based position in the section's complete displayed block order
  - before: another place, reservation, or note in the same section
  - after: another place, reservation, or note in the same section

Positions count all displayed blocks, including notes and checklists. Checklists cannot be moved
or used as before/after targets. When a note's text matches notes on several days, the one in
the same section as the before/after target is used.
For a standalone note, set target_day to move it to a different itinerary day. Use source_day
to disambiguate repeated text. Omit placement to append or specify position, before or after
on the destination day. Use wanderlog_move_place for cross-day place moves.
`.trim();

type Args = z.infer<typeof moveBlockInputSchema>;

type MoveOutcome = {
  moved: boolean;
  blockName: string;
  sectionLabel: string;
  sourceLabel?: string;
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

      // Cross-day moves reinsert a copy. A concurrent edit to the removed
      // note can be lost even when the inserted copy matches perfectly.
      const original = prepared.original;
      await submit(prepared.ops, {
        refreshOnVersionChange: true,
        async onVersionChange(snapshot) {
          if (!original) return;
          const [note, duplicate] = findBlocksById(snapshot, original.id);
          if (!duplicate && isDeepStrictEqual(note?.block, original)) return;
          let recovery: string;
          try {
            const backup = await saveBackup(ctx, snapshot, entry.version);
            recovery = `Concurrent changes saved in local itinerary backup ${backup.backup_id}.`;
          } catch {
            recovery = "The concurrent changes could not be backed up.";
          }
          throw new WanderlogError(
            `The note changed during the move. It may have moved without those edits. ${recovery} Inspect the itinerary before retrying.`,
            "write_saved_unverified",
          );
        },
      });
      try {
        return prepared.afterApply(entry.snapshot);
      } catch (err) {
        ctx.tripCache.invalidate(parsed.data.trip_key);
        throw err;
      }
    });

    const text = outcome.moved
      ? `Moved ${outcome.blockName} from position ${outcome.fromPosition}${outcome.sourceLabel ? " in " + outcome.sourceLabel : ""} to position ${outcome.toPosition} in ${outcome.sectionLabel} of "${outcome.tripTitle}".`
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

function buildDayMove(trip: TripPlan, args: Args, targetDay: string) {
  const sections = trip.itinerary.sections;
  const destination = resolveListedDay(trip, targetDay);
  const origin = args.source_day ? resolveListedDay(trip, args.source_day) : undefined;
  const candidates = findBlockCandidates(trip, args.block).filter(
    (m) => m.section.mode === "dayPlan" && (!origin || m.section === origin),
  );
  const source = pickUniqueBlock(trip, args.block, "note", candidates);
  const block = source.block;
  if (block.type !== "note" || source.section.type !== "normal" || destination.type !== "normal")
    throw new WanderlogValidationError("Only standalone notes can move between itinerary days.");
  if (source.section === destination)
    throw new WanderlogValidationError(
      "The note is already on that day. Omit target_day to reorder it.",
    );
  if (
    !Number.isSafeInteger(block.id) ||
    findBlocksById(trip, block.id).length !== 1 ||
    [source.section, destination].some(
      (day) =>
        !Number.isSafeInteger(day.id) || sections.filter((s) => s.id === day.id).length !== 1,
    )
  )
    throw new WanderlogValidationError("The note or day cannot be uniquely identified.");
  const label = sectionLabel(destination);
  const relative = args.before ?? args.after;
  const anchor = relative
    ? resolveAnchor(trip, relative, args.before !== undefined ? "before" : "after", {
        sectionId: destination.id,
        label,
      })
    : undefined;
  const index =
    anchor?.index ??
    (args.position === undefined
      ? destination.blocks.length
      : positionIndex(args.position, destination.blocks.length, label));
  const original = structuredClone(block);
  const ops: Json0Op[] = [
    { p: ["itinerary", "sections", source.sectionIndex, "blocks", source.blockIndex], ld: block },
    { p: ["itinerary", "sections", sections.indexOf(destination), "blocks", index], li: original },
  ];
  return {
    ops,
    original: original as NoteBlock,
    afterApply: (snapshot: TripPlan): MoveOutcome => {
      const [moved, duplicate] = findBlocksById(snapshot, original.id);
      const day = moved && snapshot.itinerary.sections[moved.sectionIndex];
      if (
        !moved ||
        duplicate ||
        !day ||
        day.id !== destination.id ||
        !isDeepStrictEqual(moved.block, original) ||
        (anchor
          ? day.blocks[moved.blockIndex + (args.before !== undefined ? 1 : -1)]?.id !==
            anchor.anchor.block.id
          : moved.blockIndex !== index)
      )
        throw new WanderlogError(
          "The note move could not be verified. Re-read the itinerary before retrying.",
          "move_verification_failed",
        );
      return {
        moved: true,
        blockName: blockLabel(original),
        sourceLabel: sectionLabel(source.section),
        sectionLabel: label,
        tripTitle: trip.title,
        fromPosition: source.blockIndex + 1,
        toPosition: moved.blockIndex + 1,
      };
    },
  };
}

function buildMove(
  trip: TripPlan,
  args: Args,
): {
  ops: Json0Op[];
  original?: NoteBlock;
  afterApply: (snapshot: TripPlan) => MoveOutcome;
} {
  if (args.target_day) return buildDayMove(trip, args, args.target_day);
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
        "Choose a target in the same section, or specify target_day to move a standalone note between days.",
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

import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import { NOTE_MARKDOWN_HINT } from "../rich-text.js";
import type { TripPlan } from "../types.js";
import { NOTE_REF_HINT, findBlockCandidates, pickUniqueBlock } from "./block-ref.js";
import {
  buildNoteBlock,
  describeSection,
  findBlockTargetSection,
  requireUserId,
  submitOp,
  type TargetSection,
} from "./shared.js";

export const addNoteInputSchema = z.object({
  trip_key: z
    .string()
    .min(1)
    .describe("The trip to add the note to. Use wanderlog_list_trips if you don't know the key."),
  text: z.string().min(1).describe(`The note text, can be multi-line. ${NOTE_MARKDOWN_HINT}`),
  day: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional day to add the note to. Accepts 'day 2', 'May 4', or ISO '2026-05-04'. If 'section' is also provided, the section takes precedence. Omit both to add to the 'Places to visit' list.",
    ),
  section: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional undated section to add the note to, identified by its heading (e.g. 'Notes', 'Food & Drink', or 'Places to visit'). Matching is case-insensitive and takes precedence over 'day'. Omit both to add to the 'Places to visit' list.",
    ),
  position: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      "Optional 1-based position in the target day or section's complete block order (places, notes, checklists and reservations all count). Omit to append at the end.",
    ),
  before: z
    .string()
    .min(1)
    .optional()
    .describe(
      `Optional block to insert the note immediately before: a place or reservation (same references as wanderlog_remove_place, including day filters such as "Central Park on May 4") or a note. ${NOTE_REF_HINT} Without day/section, the note goes into that block's day or section.`,
    ),
  after: z
    .string()
    .min(1)
    .optional()
    .describe("Optional block to insert the note immediately after; same references as 'before'."),
});

export const addNoteDescription = `
Adds a text note to a Wanderlog trip. Notes appear inline between places in a day, acting as
the connective tissue of the itinerary. Every well-built day should have notes between stops.
Supply "day" for a dated itinerary day or "section" for an undated section such as "Notes"
or "Food & Drink". When both are provided, "section" takes precedence. Omit both to add to
the default "Places to visit" list.

The note is appended unless one of these places it (use at most one):
- position: a 1-based position in the day or section's complete block order
- before / after: next to a place, reservation, or another note ("note: <part of its text>");
  the day or section is then taken from that block unless "day"/"section" is also given

When to add a note (do this after adding each place or group of places):
- How to get there: "Walk 15 min along the South Bank, or take the Jubilee line one stop"
- Practical tips: "Book tickets online at least 2 days ahead — sells out in summer"
- Food/drink recs: "Try the salt beef bagel at Beigel Bake — cash only, open 24hrs"
- Time guidance: "Budget 2-3 hours here. Open 10am-6pm, closed Tuesdays"
- Neighborhood context: "This area is great for wandering — no rush, just explore the lanes"

Returns a confirmation of where the note was added.
`.trim();

type Args = z.infer<typeof addNoteInputSchema>;

export async function addNote(
  ctx: AppContext,
  args: Args,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  try {
    const placements = [args.position, args.before, args.after].filter((v) => v !== undefined);
    if (placements.length > 1) {
      throw new WanderlogValidationError("Provide at most one of position, before, or after.");
    }
    const userId = requireUserId(ctx);
    const result = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const { target, index } = resolveInsertion(trip, args);
      const appended = index === target.section.blocks.length;
      // One insert with the text inline: an insert-then-edit pair leaves a
      // blank note behind whenever the second submit fails.
      const block = buildNoteBlock(userId, args.text);
      const insertOps: Json0Op[] = [
        { p: ["itinerary", "sections", target.index, "blocks", index], li: block },
      ];
      await submit(insertOps);
      return {
        targetLabel: appended ? target.label : `${target.label} at position ${index + 1}`,
        tripTitle: entry.snapshot.title,
      };
    });

    const preview = args.text.length > 60 ? `${args.text.slice(0, 57)}…` : args.text;
    const text = `Added note "${preview}" to ${result.targetLabel} in "${result.tripTitle}".`;
    return { content: [{ type: "text", text }] };
  } catch (err) {
    const msg =
      err instanceof WanderlogError
        ? err.toUserMessage()
        : `Unexpected error: ${(err as Error).message}`;
    return { content: [{ type: "text", text: msg }], isError: true };
  }
}

function resolveInsertion(trip: TripPlan, args: Args): { target: TargetSection; index: number } {
  const anchorRef = args.before ?? args.after;
  if (anchorRef === undefined) {
    const target = findBlockTargetSection(trip, args, "note");
    const count = target.section.blocks.length;
    if (args.position !== undefined && args.position > count + 1) {
      throw new WanderlogValidationError(
        `Position ${args.position} is outside ${target.label}, which has ${count} blocks.`,
        `Use a position from 1 to ${count + 1} (${count + 1} appends).`,
      );
    }
    return { target, index: args.position !== undefined ? args.position - 1 : count };
  }

  const relation = args.before !== undefined ? "before" : "after";
  const scoped =
    args.day !== undefined || args.section !== undefined
      ? findBlockTargetSection(trip, args, "note")
      : undefined;
  const candidates = findBlockCandidates(trip, anchorRef);
  const inScope = scoped
    ? candidates.filter((candidate) => candidate.section.id === scoped.section.id)
    : candidates;
  if (scoped && candidates.length > 0 && inScope.length === 0) {
    throw new WanderlogValidationError(
      `"${anchorRef}" is not in ${scoped.label}.`,
      "Drop day/section to use the block's own day or section, or pick a block in the target.",
    );
  }
  const anchor = pickUniqueBlock(trip, anchorRef, `${relation} target`, inScope);
  const target: TargetSection = scoped ?? {
    index: anchor.sectionIndex,
    section: anchor.section,
    label: describeSection(anchor.section),
  };
  return { target, index: relation === "before" ? anchor.blockIndex : anchor.blockIndex + 1 };
}

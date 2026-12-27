// Based on the behavior of shaikhspeare/wanderlog-mcp PR #112.
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import { resolveListedDay } from "../resolvers/day.js";
import { isPlaceBlock, type Section } from "../types.js";
import { localClockMinutes, submitOp } from "./shared.js";

export const sortDayInputSchema = z.object({
  trip_key: z.string().min(1).describe("The Wanderlog trip key."),
  day: z
    .string()
    .trim()
    .min(1)
    .describe(
      "Day number from wanderlog_list_sections (e.g. 'day 2') or a unique date (e.g. '2026-05-04').",
    ),
});

export const sortDayDescription =
  "Sort one day's places by local start time, earliest first. Equal minutes keep their order. Notes, checklists and places without a valid start time keep their positions. Already sorted days require no write.";

function uniqueSection(sections: Section[], id: number) {
  if (!Number.isSafeInteger(id)) return;
  const matches = sections.filter((section) => section.id === id);
  return matches.length === 1 ? matches[0] : undefined;
}

export async function sortDay(ctx: AppContext, args: z.infer<typeof sortDayInputSchema>) {
  try {
    const text = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const day = resolveListedDay(trip, args.day);
      if (!uniqueSection(trip.itinerary.sections, day.id)) {
        throw new WanderlogValidationError(
          "Cannot sort this day because its section ID is invalid or duplicated.",
        );
      }
      const index = trip.itinerary.sections.indexOf(day);
      const slots = day.blocks.flatMap((block, position) => {
        const time = isPlaceBlock(block) ? localClockMinutes(block.startTime) : undefined;
        return time === undefined ? [] : [{ position, time, block }];
      });
      const sorted = [...slots].sort((a, b) => a.time - b.time);
      const expected = [...day.blocks];
      const ops: Json0Op[] = [];
      const path = ["itinerary", "sections", index, "blocks"];
      for (const [i, { position }] of slots.entries()) {
        const wanted = sorted[i]!.block;
        if (expected[position] === wanted) continue;
        const from = expected.indexOf(wanted, position + 1);
        // Swap the two timed places. After the first move the displaced
        // place is one slot to the right, even across a run of fixed blocks.
        ops.push({ p: [...path, from], lm: position });
        if (from > position + 1) ops.push({ p: [...path, position + 1], lm: from });
        expected[from] = expected[position]!;
        expected[position] = wanted;
      }
      if (!ops.length) return "Day already sorted. No changes made.";
      await submit(ops);
      const actual = uniqueSection(entry.snapshot.itinerary.sections, day.id);
      if (
        !actual ||
        actual.mode !== "dayPlan" ||
        actual.date !== day.date ||
        actual.blocks.length !== expected.length ||
        actual.blocks.some((block, i) => {
          const original = expected[i]!;
          return (
            block.id !== original.id ||
            block.type !== original.type ||
            (isPlaceBlock(block) &&
              isPlaceBlock(original) &&
              block.startTime !== original.startTime)
          );
        })
      ) {
        throw new WanderlogError(
          "Could not verify the sorted day. Read the trip again before retrying.",
          "stale_target",
        );
      }
      return `Sorted ${slots.length} timed places by start time on ${day.date ?? args.day}.`;
    });
    return { content: [{ type: "text" as const, text }] };
  } catch (err) {
    const text =
      err instanceof WanderlogError
        ? err.toUserMessage()
        : `Unexpected error: ${(err as Error).message}`;
    return { content: [{ type: "text" as const, text }], isError: true };
  }
}

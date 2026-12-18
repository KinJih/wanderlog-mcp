import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError } from "../errors.js";
import { isPlaceBlock } from "../types.js";
import { findBlocksById, setField } from "./bookings-shared.js";
import { modeSchema } from "./get-travel-times.js";
import { resolveOrganizationTarget, resolvePlaceWithinSection } from "./organization-shared.js";
import { submitOp } from "./shared.js";

export const setTravelModeInputSchema = {
  trip_key: z.string().min(1),
  day: z
    .string()
    .trim()
    .min(1)
    .describe("Day containing the destination, e.g. day 2 or 2026-05-04."),
  place_ref: z
    .string()
    .trim()
    .min(1)
    .describe("Destination within that day. Use an ordinal for duplicates, e.g. 2nd Starbucks."),
  mode: modeSchema
    .or(z.literal("default"))
    .describe("Travel mode to this stop. Use default to clear the override."),
};
export const setTravelModeDescription =
  "Save the travel mode for the incoming leg to a place on an itinerary day. The setting stays with the destination if reordered. Use wanderlog_get_travel_times for a read-only estimate.";

type Args = z.infer<z.ZodObject<typeof setTravelModeInputSchema>>;

export async function setTravelMode(ctx: AppContext, args: Args) {
  try {
    const text = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const day = resolveOrganizationTarget(entry.snapshot, { day: args.day });
      const { block, blockIndex } = resolvePlaceWithinSection(entry.snapshot, day, args.place_ref);
      if (!Number.isSafeInteger(block.id) || findBlocksById(entry.snapshot, block.id).length !== 1)
        throw new WanderlogError(
          "Destination block ID is missing or duplicated.",
          "invalid_block_id",
        );
      const mode = args.mode === "default" ? null : args.mode;
      if ((block.travelMode ?? null) === mode) return "Travel mode already set. No change made.";
      const p = ["itinerary", "sections", day.index, "blocks", blockIndex, "travelMode"];
      const saved = await submit([setField(p, block.travelMode, mode)], {
        refreshOnVersionChange: true,
      });
      const [match, duplicate] = findBlocksById(saved, block.id);
      if (
        !match ||
        duplicate ||
        saved.itinerary.sections[match.sectionIndex]?.id !== day.section.id ||
        !isPlaceBlock(match.block) ||
        (match.block.travelMode ?? null) !== mode
      )
        throw new WanderlogError(
          "Travel mode change could not be verified. Re-read the day before retrying.",
          "stale_target",
        );
      return `Travel mode to ${block.place.name}: ${args.mode}.`;
    });
    return { content: [{ type: "text" as const, text }] };
  } catch (err) {
    const text =
      err instanceof WanderlogError ? err.toUserMessage() : "Could not change the travel mode.";
    return { content: [{ type: "text" as const, text }], isError: true };
  }
}

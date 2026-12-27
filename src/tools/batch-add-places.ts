import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import { resolveListedDay } from "../resolvers/day.js";
import type { TripPlan } from "../types.js";
import { findBlocksById } from "./bookings-shared.js";
import { addPlaceInputSchema as single } from "./add-place.js";
import {
  buildNoteDelta,
  buildPlaceBlock,
  createIdAllocator,
  findTripCenter,
  requireUserId,
  submitOp,
  validateTimeInputs,
} from "./shared.js";

const itemSchema = z.strictObject({
  place: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Name with exactly one search result. Supply either place or place_id."),
  place_id: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Exact Google place ID from wanderlog_search_places."),
  day: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Day number or YYYY-MM-DD. Defaults to Places to visit."),
  start_time: single.start_time,
  end_time: single.end_time,
  overnight: single.overnight,
  note: single.note,
});

export const batchAddPlacesInputSchema = z.strictObject({
  trip_key: single.trip_key,
  places: z.array(itemSchema).min(1),
  preview: z
    .boolean()
    .optional()
    .describe("Defaults to true. Set false to write the validated batch."),
});

function destination(trip: TripPlan, day?: string) {
  const sections = trip.itinerary.sections;
  const matches = day
    ? [resolveListedDay(trip, day)]
    : sections.filter(
        (s) =>
          s.type === "normal" &&
          s.mode === "placeList" &&
          (s.heading === "Places to visit" || s.heading === ""),
      );
  const target = matches[0];
  if (
    !target ||
    matches.length !== 1 ||
    !Number.isSafeInteger(target.id) ||
    sections.filter((s) => s.id === target.id).length !== 1
  ) {
    throw new WanderlogValidationError(
      `Cannot uniquely identify ${day ?? "Places to visit"}. Specify a unique day.`,
    );
  }
  return target;
}

export async function batchAddPlaces(
  ctx: AppContext,
  input: z.infer<typeof batchAddPlacesInputSchema>,
) {
  try {
    const { trip_key, places, preview = true } = batchAddPlacesInputSchema.parse(input);
    const userId = requireUserId(ctx);
    const { snapshot, geos, version } = await ctx.tripCache.getEntry(trip_key);
    const center = findTripCenter(snapshot, geos);
    const targets = places.map((item, i) => {
      if (!!item.place === !!item.place_id)
        throw new WanderlogValidationError(
          `Item ${i + 1} requires exactly one of place or place_id.`,
        );
      if (item.end_time && !item.start_time)
        throw new WanderlogValidationError(`Item ${i + 1} needs start_time with end_time.`);
      validateTimeInputs(item.start_time, item.end_time, item.overnight);
      return destination(snapshot, item.day);
    });
    const nextId = createIdAllocator(snapshot);
    const ops: (Json0Op & { li: ReturnType<typeof buildPlaceBlock> })[] = [];
    const counts = new Map<number, number>();
    const lines: string[] = [];
    for (const [i, item] of places.entries()) {
      let id = item.place_id;
      if (!id) {
        if (!center)
          throw new WanderlogValidationError("No trip location available. Use place_id.");
        const results = await ctx.rest.searchPlacesAutocomplete({
          input: item.place!,
          sessionToken: crypto.randomUUID(),
          location: { latitude: center.lat, longitude: center.lng },
          radius: 15000,
        });
        if (results.length !== 1 || !results[0]?.place_id)
          throw new WanderlogValidationError(
            `Item ${i + 1} "${item.place}" has ${results.length} matches. Use wanderlog_search_places and specify place_id.`,
          );
        id = results[0].place_id;
      }
      const detail = await ctx.rest.getPlaceDetails(id);
      if (!detail.name || detail.place_id !== id)
        throw new WanderlogValidationError(`Could not verify place_id for item ${i + 1}.`);
      const block = buildPlaceBlock(detail, userId, {
        id: nextId(),
        startTime: item.start_time,
        endTime: item.end_time,
      });
      if (item.note) block.text = buildNoteDelta(item.note);
      if (!preview) {
        const photos = await ctx.rest.getPlacePhotos(detail);
        if (photos.length) block.imageKeys = photos;
      }
      const target = targets[i]!;
      const index = snapshot.itinerary.sections.indexOf(target);
      const position = counts.get(index) ?? target.blocks.length;
      counts.set(index, position + 1);
      ops.push({ p: ["itinerary", "sections", index, "blocks", position], li: block });
      lines.push(
        `${i + 1}. ${detail.name} (${id}) → ${target.date ?? item.day ?? "Places to visit"} #${position + 1} ${[item.start_time, item.end_time].filter(Boolean).join("–")} ${item.note ?? ""}`.trim(),
      );
    }
    if (!preview)
      await submitOp(ctx, trip_key, async (entry, submit) => {
        // Place lookups run outside the lock. Never reuse indices after a concurrent edit.
        if (entry.version !== version || entry.snapshot !== snapshot)
          throw new WanderlogValidationError("Trip changed during place lookup. Preview again.");
        // The local JSON0 applier inserts li by reference. Keep the expected blocks independent.
        const saved = await submit(structuredClone(ops), { refreshOnVersionChange: true });
        for (const [i, op] of ops.entries()) {
          const target = targets[i]!;
          let section;
          try {
            section = destination(saved, places[i]!.day);
          } catch (error) {
            if (!(error instanceof WanderlogValidationError)) throw error;
          }
          if (
            !section ||
            section.id !== target.id ||
            section.date !== target.date ||
            !isDeepStrictEqual(section.blocks[op.p[4] as number], op.li) ||
            findBlocksById(saved, op.li.id).length !== 1
          )
            throw new WanderlogError(
              "Wanderlog saved the batch, but the destination, content or order could not be verified. Read the trip before retrying to avoid duplicates.",
              "write_saved_unverified",
            );
        }
      });
    const text = [
      `${preview ? "Preview (no changes)" : "Added"} — ${places.length} places in "${snapshot.title}"`,
      ...lines,
    ].join("\n");
    return { content: [{ type: "text" as const, text }] };
  } catch (err) {
    const text = err instanceof WanderlogError ? err.toUserMessage() : (err as Error).message;
    return { content: [{ type: "text" as const, text }], isError: true };
  }
}

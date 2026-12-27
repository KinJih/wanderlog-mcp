import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import type { FlightBlock, TransitBlock, PlaceBlock, TripPlan } from "../types.js";
import { isRentalCarBlock, isTransitBlock } from "../types.js";
import { validateLocalReversal } from "./bookings-shared.js";
import { isValidDate, localClockMinutes, submitOp, validateDateRange } from "./shared.js";

export const shiftTripDatesInputSchema = z.strictObject({
  trip_key: z.string().min(1),
  days: z
    .number()
    .int()
    .refine((n) => n !== 0, "Choose a nonzero number of days.")
    .describe("Positive moves later, negative moves earlier."),
  preview: z.boolean().optional().describe("Defaults to true. Set false to apply the shift."),
});

function shiftPlan(trip: TripPlan, days: number) {
  const ops: Json0Op[] = [];
  const lines: string[] = [];
  // Compare by identity, so an unrelated insertion cannot invalidate array positions.
  const schedule = new Map<string, string>();
  const sections = trip.itinerary.sections;
  // Use section/block IDs in place of list indexes when comparing field paths.
  function fieldKey(path: Json0Op["p"]) {
    const [, , i, , j] = path;
    if (typeof i !== "number") return JSON.stringify(path);
    const section = sections[i]!;
    if (typeof j !== "number") return JSON.stringify([section.id, ...path.slice(3)]);
    const block = section.blocks[j]!;
    return JSON.stringify([section.id, block.id, block.type, ...path.slice(5)]);
  }
  function move(path: Json0Op["p"], value: string, label: string, suffix = "") {
    if (!isValidDate(value))
      throw new WanderlogValidationError(`Invalid date at ${label}: ${value}`);
    const date = new Date(value + "T00:00:00Z");
    date.setUTCDate(date.getUTCDate() + days);
    if (
      !Number.isFinite(date.getTime()) ||
      date.getUTCFullYear() < 100 ||
      date.getUTCFullYear() > 9999
    )
      throw new WanderlogValidationError("Shift would exceed supported calendar dates.");
    const result = date.toISOString().slice(0, 10);
    schedule.set(fieldKey(path), result + suffix);
    ops.push({ p: path, od: value + suffix, oi: result + suffix });
    lines.push(`${label}: ${value} → ${result}`);
  }
  move(["startDate"], trip.startDate, "Trip start");
  move(["endDate"], trip.endDate, "Trip end");
  validateDateRange(trip.startDate, trip.endDate);
  const dates = new Set<string>();
  const ids = new Set<number>();
  const duplicates = new Set<number>();
  for (const section of sections) {
    for (const block of section.blocks) {
      if (ids.has(block.id)) duplicates.add(block.id);
      ids.add(block.id);
    }
  }
  for (const [i, section] of trip.itinerary.sections.entries()) {
    const beforeSection = schedule.size;
    const base = ["itinerary", "sections", i];
    if (section.mode === "dayPlan") {
      const date = section.date;
      if (!date || dates.has(date) || date < trip.startDate || date > trip.endDate)
        throw new WanderlogValidationError(`Missing, duplicate or out-of-range day: ${date}`);
      dates.add(date);
      move([...base, "date"], date, `Day #${section.id}`);
    }
    for (const [j, b] of section.blocks.entries()) {
      const beforeBlock = schedule.size;
      const path = [...base, "blocks", j];
      const label = `${b.type} #${b.id}`;
      function endpoints(
        first: string | null | undefined,
        last: string | null | undefined,
        a: string[],
        c: string[],
      ) {
        schedule.set(fieldKey(path), b.type);
        if (first != null) move([...path, ...a], first, `${label} ${a.join(".")}`);
        if (last != null) move([...path, ...c], last, `${label} ${c.join(".")}`);
        if ((b.type === "place" || b.type === "rentalCar") && first && last)
          validateDateRange(first, last);
      }
      if (b.type === "place") {
        const place = b as PlaceBlock;
        if (place.hotel)
          endpoints(
            place.hotel.checkIn,
            place.hotel.checkOut,
            ["hotel", "checkIn"],
            ["hotel", "checkOut"],
          );
        for (const key of ["startTime", "endTime"] as const) {
          const time = place[key];
          if (time && /^\d{4}-/.test(time)) {
            if (localClockMinutes(time) === undefined)
              throw new WanderlogValidationError(`Invalid ${key} at ${label}`);
            move([...path, key], time.slice(0, 10), `${label} ${key}`, time.slice(10));
          }
        }
      } else if (isRentalCarBlock(b)) {
        endpoints(b.pickUp?.date, b.dropOff?.date, ["pickUp", "date"], ["dropOff", "date"]);
      } else if (isTransitBlock(b) || b.type === "flight") {
        const leg = b as FlightBlock | TransitBlock;
        endpoints(leg.depart?.date, leg.arrive?.date, ["depart", "date"], ["arrive", "date"]);
        // The transit and flight editors allow local reversal but do not store the override.
        validateLocalReversal(leg.depart ?? {}, leg.arrive ?? {});
      }
      if (schedule.size > beforeBlock && (!Number.isSafeInteger(b.id) || duplicates.has(b.id)))
        throw new WanderlogValidationError("Missing or duplicate block ID: " + b.id);
    }
    if (
      schedule.size > beforeSection &&
      (!Number.isSafeInteger(section.id) ||
        sections.filter((s) => s.id === section.id).length !== 1)
    )
      throw new WanderlogValidationError("Missing or duplicate section ID: " + section.id);
  }
  return { ops, lines, schedule };
}

export async function shiftTripDates(
  ctx: AppContext,
  input: z.infer<typeof shiftTripDatesInputSchema>,
) {
  try {
    const { trip_key, days, preview = true } = shiftTripDatesInputSchema.parse(input);
    const text = await submitOp(ctx, trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const { ops, lines, schedule } = shiftPlan(trip, days);
      if (!preview) {
        const saved = await submit(ops, { refreshOnVersionChange: true });
        let verified = false;
        try {
          verified = isDeepStrictEqual(schedule, shiftPlan(saved, 0).schedule);
        } catch (error) {
          if (!(error instanceof WanderlogValidationError)) throw error;
        }
        if (!verified)
          throw new WanderlogError(
            "Wanderlog saved the shift, but the days or bookings changed during the write. Read the trip and check all dates before retrying to avoid shifting twice.",
            "write_saved_unverified",
          );
      }
      return [
        `${preview ? "Preview (no changes)" : "Shifted"} — "${trip.title}" by ${days} days.`,
        "Only Wanderlog records are affected. Actual reservations are unchanged.",
        ...lines,
      ].join("\n");
    });
    return { content: [{ type: "text" as const, text }] };
  } catch (err) {
    const text = err instanceof WanderlogError ? err.toUserMessage() : (err as Error).message;
    return { content: [{ type: "text" as const, text }], isError: true };
  }
}

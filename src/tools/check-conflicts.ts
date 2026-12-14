// Adapted from shaikhspeare/wanderlog-mcp PR #94 (Drakodelic, MIT)
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError } from "../errors.js";
import { getDaySections, resolveDay } from "../resolvers/day.js";
import {
  isPlaceBlock,
  isTransitBlock,
  type FlightBlock,
  type PlaceBlock,
  type TransitBlock,
  type TripPlan,
} from "../types.js";
import { isValidDate } from "./shared.js";

export const checkConflictsInputSchema = {
  trip_key: z.string().min(1).describe("The Wanderlog trip key."),
  day: z
    .string()
    .optional()
    .describe(
      "Check one day ('day 2', 'May 4', or '2026-05-04'). Omit for all days and trip-level checks.",
    ),
};

const LIMITS = "Opening hours, travel time and unrecorded bookings are not verified.";
export const checkConflictsDescription = [
  "Read-only check for scheduling overlaps, invalid times, busy days and booking date conflicts.",
  "Wanderlog does not store the overnight flag. An earlier end time is treated as a possible visit that ends after midnight.",
  "Travel times are compared as local clocks. Time zone overrides are not stored.",
  LIMITS,
].join(" ");

const BUSY_DAY_LIMIT = 8;
const DAY = 24 * 60;
type Severity = "error" | "warning" | "info";
type Report = (date: string | null, severity: Severity, kind: string, message: string) => void;
type Event = { date: string; name: string; start: number; end: number; leg: boolean };

// Keep the displayed local clock even for ISO timestamps, as in get_trip.
function minutes(value?: string): number | undefined {
  if (typeof value !== "string") return;
  const match =
    /^(?:(\d{4}-\d{2}-\d{2})T)?([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/.exec(
      value,
    );
  if (!match || (match[1] && !isValidDate(match[1]))) return;
  return Number(match[2]) * 60 + Number(match[3]);
}

// UTC midnight gives local calendar days a fixed spacing across DST changes.
function midnight(date: string) {
  return Date.parse(date + "T00:00Z") / 60000;
}

function visit(block: PlaceBlock, date: string, report: Report): Event | undefined {
  const name = block.place.name;
  const start = minutes(block.startTime);
  const end = minutes(block.endTime);
  if (block.startTime == null && block.endTime == null) return;
  if (start === undefined || (block.endTime != null && end === undefined) || start === end) {
    report(
      date,
      "error",
      "invalid_time",
      `${name} has invalid times (${block.startTime ?? "missing"} to ${block.endTime ?? "missing"}).`,
    );
    return;
  }
  if (end !== undefined && end < start) {
    report(date, "info", "overnight", `${name} possibly ends after midnight at ${block.endTime}.`);
  }
  // A start alone is a point. Never invent a duration for it.
  const stop = end === undefined ? start : end < start ? end + DAY : end;
  return { name, date, start: midnight(date) + start, end: midnight(date) + stop, leg: false };
}

function legEvent(
  block: TransitBlock | FlightBlock,
  day: string | null,
  report: Report,
): Event | undefined {
  const { depart, arrive } = block;
  const label =
    block.type === "flight"
      ? `${block.flightInfo?.airline?.iata ?? ""}${block.flightInfo?.number ?? ""}`
      : [block.carrier, block.depart?.place?.name, block.arrive?.place?.name]
          .filter(Boolean)
          .join(" ");
  const name = `${block.type} ${label || "#" + block.id}`;
  const date = day ?? depart?.date ?? arrive?.date ?? null;
  for (const [key, endpoint] of [
    ["departure", depart],
    ["arrival", arrive],
  ] as const) {
    if (day && endpoint?.date && endpoint.date !== day) {
      report(
        day,
        "warning",
        "date_mismatch",
        `${name} ${key} is on ${endpoint.date}, outside this day.`,
      );
    }
    if (endpoint?.time != null && minutes(endpoint.time) === undefined) {
      report(date, "error", "invalid_time", `${name} has invalid ${key} time ${endpoint.time}.`);
    }
  }
  const from = depart?.date ?? day;
  const to = arrive?.date ?? day;
  if (!from || !to) return;
  const start = minutes(depart?.time);
  const end = minutes(arrive?.time);
  // Missing clocks give the widest possible interval, as in flight validation.
  const reversal = midnight(from) + (start ?? 0) - (midnight(to) + (end ?? DAY - 1));
  const impossible = reversal > 26 * 60;
  // Our writers do not persist the override. Honor an explicit one on imported blocks.
  const allowed =
    ("allow_local_time_reversal" in block && block.allow_local_time_reversal === true) ||
    ("allowLocalTimeReversal" in block && block.allowLocalTimeReversal === true);
  if (impossible || (reversal > 0 && !allowed)) {
    report(
      date,
      impossible ? "error" : "warning",
      "arrival_before_departure",
      `${name} arrives before departure in local time. ${impossible ? "Difference exceeds 26 hours." : "Check time zones."}`,
    );
  }
  if (from !== to || start === undefined || end === undefined || end <= start) return;
  return { date: from, name, start: midnight(from) + start, end: midnight(to) + end, leg: true };
}

function outside(trip: TripPlan, date: string) {
  return date < trip.startDate || date > trip.endDate;
}

function checkHotel(trip: TripPlan, block: PlaceBlock, day: string | null, report: Report) {
  if (!block.hotel) return;
  const { checkIn, checkOut } = block.hotel;
  const name = block.place.name;
  if (checkIn && checkOut && checkOut < checkIn) {
    report(
      day,
      "error",
      "invalid_stay",
      `${name} checks out ${checkOut} before check-in ${checkIn}.`,
    );
  } else if (day && ((checkIn && day < checkIn) || (checkOut && day > checkOut))) {
    report(
      day,
      "warning",
      "outside_stay",
      `${name} is listed outside its stay (${checkIn ?? "?"} to ${checkOut ?? "?"}).`,
    );
  }
  if ((checkIn && outside(trip, checkIn)) || (checkOut && outside(trip, checkOut))) {
    report(
      day,
      "warning",
      "outside_trip",
      `${name} stay (${checkIn ?? "?"} to ${checkOut ?? "?"}) extends outside the trip.`,
    );
  }
}

function checkOverlaps(events: Event[], selected: string | undefined, report: Report) {
  events.sort((a, b) => a.start - b.start || b.end - a.end);
  for (const [i, a] of events.entries()) {
    for (let j = i + 1; j < events.length; j++) {
      const b = events[j]!;
      if (b.start >= a.end) break;
      if (a.leg && b.leg) continue;
      if (selected && selected !== a.date && selected !== b.date) continue;
      const day = selected ?? a.date;
      const previous = day === a.date ? a.name : `${a.name} on ${a.date}`;
      const next = day === b.date ? b.name : `${b.name} on ${b.date}`;
      report(day, "error", "time_overlap", `${previous} overlaps ${next}.`);
    }
  }
}

function analyze(trip: TripPlan, selected?: string) {
  const groups = new Map<string, string[]>();
  const counts = { error: 0, warning: 0, info: 0 };
  const report: Report = (date, severity, kind, message) => {
    if (selected && date !== selected) return;
    const key = date ?? "Trip";
    const lines = groups.get(key) ?? [];
    lines.push(`${severity} ${kind}: ${message}`);
    groups.set(key, lines);
    counts[severity]++;
  };
  const days = new Set(getDaySections(trip));
  const dates = new Set([...days].map((day) => day.date));
  const events: Event[] = [];
  for (const section of trip.itinerary.sections) {
    const day = days.has(section) ? section.date : null;
    if (day && outside(trip, day)) {
      report(
        day,
        "warning",
        "outside_trip",
        `Day ${day} is outside ${trip.startDate} to ${trip.endDate}.`,
      );
    }
    let places = 0;
    for (const block of section.blocks) {
      if (isPlaceBlock(block)) {
        checkHotel(trip, block, day, report);
        if (!day) continue;
        places++;
        const event = visit(block, day, report);
        if (event && Number.isFinite(event.start)) events.push(event);
      } else if (isTransitBlock(block) || block.type === "flight") {
        const event = legEvent(block as TransitBlock | FlightBlock, day, report);
        if (event && Number.isFinite(event.start) && dates.has(event.date)) events.push(event);
      }
    }
    if (day && places > BUSY_DAY_LIMIT)
      report(day, "warning", "busy_day", `${places} places scheduled.`);
  }
  checkOverlaps(events, selected, report);
  const lines = groups.size
    ? [...groups.keys()].sort().map((key) => [key, ...groups.get(key)!].join("\n"))
    : ["No conflicts found."];
  return [
    ...lines,
    LIMITS,
    `Summary: ${counts.error} errors, ${counts.warning} warnings, ${counts.info} info`,
  ].join("\n");
}

export async function checkConflicts(ctx: AppContext, args: { trip_key: string; day?: string }) {
  try {
    const trip = await ctx.tripCache.read(args.trip_key);
    const selected = args.day === undefined ? undefined : resolveDay(trip, args.day).date!;
    const text = analyze(trip, selected);
    return { content: [{ type: "text" as const, text }] };
  } catch (err) {
    const text =
      err instanceof WanderlogError
        ? err.toUserMessage()
        : `Unexpected error: ${(err as Error).message}`;
    return { content: [{ type: "text" as const, text }], isError: true };
  }
}

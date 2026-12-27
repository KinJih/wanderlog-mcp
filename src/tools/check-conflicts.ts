// Adapted from shaikhspeare/wanderlog-mcp PR #94 (Drakodelic, MIT)
import { hoursConflict } from "./conflict-hours.js";
import { modeSchema } from "./get-travel-times.js";
import type { DistanceInfo, PlaceData, TripResources } from "../types.js";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError } from "../errors.js";
import { isBookingPlaceBlock } from "../resolvers/booking-ref.js";
import { resolveDay } from "../resolvers/day.js";
import {
  isPlaceBlock,
  isTransitBlock,
  type FlightBlock,
  type HotelBooking,
  type PlaceBlock,
  type TransitBlock,
  type TripPlan,
} from "../types.js";
import { isValidDate, localClockMinutes as minutes } from "./shared.js";

export const checkConflictsInputSchema = {
  trip_key: z.string().min(1).describe("The Wanderlog trip key."),
  day: z
    .string()
    .optional()
    .describe(
      "Check one day ('day 2', 'May 4', or '2026-05-04'). Omit for all days and trip-level checks.",
    ),
};

const LIMITS =
  "Opening hours are weekly only (verify holidays). Travel times use Wanderlog route estimates without live traffic. Unknown data and unrecorded bookings are skipped.";
export const checkConflictsDescription = [
  "Read-only check for scheduling overlaps, invalid times, busy days, booking date conflicts, short travel gaps and opening hours. Uses saved data first, then up to four directions and four place lookups.",
  "Wanderlog does not store the overnight flag. An earlier end time is treated as a possible visit that ends after midnight.",
  "Travel times are compared as local clocks. Time zone overrides are not stored.",
  LIMITS,
].join(" ");

const BUSY_DAY_LIMIT = 8;
const MAX_PAIRS_PER_DAY = 20;
const MAX_ISSUES = 100;
const DAY = 24 * 60;
type Severity = "error" | "warning" | "info";
type Report = (date: string | null, severity: Severity, kind: string, message: string) => void;
type Event = { date: string; name: string; start: number; end: number };

// Keep the displayed calendar date and clock, without shifting ISO offsets to UTC.
function calendarDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const date = value.slice(0, 10);
  return isValidDate(date) &&
    (value === date || (value[10] === "T" && minutes(value) !== undefined))
    ? date
    : null;
}

// Bound imported labels and invalid fields before composing each issue.
function bounded(value: unknown) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  const text = String(value);
  return (text.length > 120 ? text.slice(0, 117) + "..." : text).replace(/[\r\n]/g, " ");
}

// UTC midnight gives local calendar days a fixed spacing across DST changes.
function midnight(date: string) {
  return Date.parse(date + "T00:00Z") / 60000;
}

function visit(block: PlaceBlock, date: string, report: Report): Event | undefined {
  const name = bounded(block.place.name);
  const start = minutes(block.startTime);
  const end = minutes(block.endTime);
  if (block.startTime == null && block.endTime == null) return;
  if (
    (block.startTime != null && start === undefined) ||
    (block.endTime != null && end === undefined) ||
    start === end
  ) {
    report(
      date,
      "error",
      "invalid_time",
      `${name} has invalid times (${bounded(block.startTime ?? "missing")} to ${bounded(block.endTime ?? "missing")}).`,
    );
    return;
  }
  // annotate_place accepts either clock alone. Points coincide at the same minute.
  const begin = start ?? end!;
  let stop = end ?? begin;
  if (stop < begin) {
    report(
      date,
      "info",
      "overnight",
      `${name} possibly ends after midnight at ${bounded(block.endTime)}.`,
    );
    stop += DAY;
  }
  return { name, date, start: midnight(date) + begin, end: midnight(date) + stop };
}

function legEvent(
  block: TransitBlock | FlightBlock,
  day: string | null,
  outside: (date: string) => boolean,
  report: Report,
): Event | undefined {
  const { depart, arrive } = block;
  const label =
    block.type === "flight"
      ? bounded(block.flightInfo?.airline?.iata) + bounded(block.flightInfo?.number)
      : [block.carrier, block.depart?.place?.name, block.arrive?.place?.name]
          .map(bounded)
          .filter(Boolean)
          .join(" ");
  const name = `${block.type} ${bounded(label) || "#" + bounded(block.id)}`;
  function endpointDate(endpoint: typeof depart, key: string) {
    // Only missing dates inherit the section date. Never replace an invalid date.
    const date = endpoint?.date ? calendarDate(endpoint.date) : day;
    if (endpoint?.date && !date) {
      report(
        day,
        "error",
        "invalid_date",
        `${name} has invalid ${key} date ${bounded(endpoint.date)}.`,
      );
    }
    // Endpoint findings belong to the local day of that endpoint.
    if (date && endpoint?.date && outside(date)) {
      report(date, "warning", "outside_trip", `${name} ${key} on ${date} is outside the trip.`);
    }
    if (endpoint?.time != null && minutes(endpoint.time) === undefined) {
      report(
        date ?? day,
        "error",
        "invalid_time",
        `${name} has invalid ${key} time ${bounded(endpoint.time)}.`,
      );
    }
    return date;
  }
  const from = endpointDate(depart, "departure");
  const to = endpointDate(arrive, "arrival");
  // The section anchors departure. A later arrival can legitimately cross midnight.
  if (day && from && from !== day) {
    report(day, "warning", "date_mismatch", `${name} departure is on ${from}, outside this day.`);
  }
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
  // Only the flight writer requires strictly increasing local timestamps.
  const equalFlight =
    block.type === "flight" && start !== undefined && end !== undefined && reversal === 0;
  if (impossible || ((reversal > 0 || equalFlight) && !allowed)) {
    report(
      to,
      impossible ? "error" : "warning",
      "arrival_before_departure",
      `${name} arrives at or before departure in local time. ${impossible ? "Difference exceeds 26 hours." : "Check time zones."}`,
    );
  }
  if (start === undefined || end === undefined || impossible) return;
  return { date: from, name, start: midnight(from) + start, end: midnight(to) + end };
}

function checkHotel(
  hotel: HotelBooking,
  name: string,
  day: string | null,
  outside: (date: string) => boolean,
  report: Report,
) {
  const checkIn = calendarDate(hotel.checkIn);
  const checkOut = calendarDate(hotel.checkOut);
  if ((hotel.checkIn && !checkIn) || (hotel.checkOut && !checkOut)) {
    report(day, "error", "invalid_date", `${name} has an invalid stay date.`);
  }
  // Hotel writers require at least one night, regardless of clock times.
  if (checkIn && checkOut && checkOut <= checkIn) {
    report(
      day,
      "error",
      "invalid_stay",
      `${name} checks out ${checkOut} on or before check-in ${checkIn}.`,
    );
  } else if (day && ((checkIn && day < checkIn) || (checkOut && day > checkOut))) {
    report(
      day,
      "warning",
      "outside_stay",
      `${name} is listed outside its stay (${checkIn ?? "?"} to ${checkOut ?? "?"}).`,
    );
  }
  if ((checkIn && outside(checkIn)) || (checkOut && outside(checkOut))) {
    report(
      day,
      "warning",
      "outside_trip",
      `${name} stay (${checkIn ?? "?"} to ${checkOut ?? "?"}) extends outside the trip.`,
    );
  }
}

function checkOverlaps(
  events: Event[],
  selected: string | undefined,
  report: Report,
  budget: number,
) {
  // Expire half-open intervals before starts. Points stay active through their minute.
  const expiry = (event: Event) => (event.end === event.start ? event.start + 1 : event.end);
  const starts = [...events].sort((a, b) => a.start - b.start || b.end - a.end);
  const ends = [...events].sort((a, b) => expiry(a) - expiry(b));
  const active = new Set<Event>();
  let pastSelected = false;
  let cursor = 0;
  let omitted = 0;
  let lastDay = "";
  let remaining = 0;
  const since = selected ? midnight(selected) : -Infinity;
  for (const event of starts) {
    while (cursor < ends.length && expiry(ends[cursor]!) <= event.start) {
      active.delete(ends[cursor++]!);
    }
    if (expiry(event) <= since) continue;
    const day = selected ?? event.date;
    if (day !== lastDay) {
      lastDay = day;
      remaining = MAX_PAIRS_PER_DAY;
    }
    // Include tails on the selected day and later conflicts of events starting that day.
    if (selected && event.date > selected && !pastSelected) {
      pastSelected = true;
      for (const earlier of active) if (earlier.date !== selected) active.delete(earlier);
    }
    // Active size gives the exact omitted count without visiting skipped pairs.
    const limit = Math.min(remaining, budget, active.size);
    budget -= limit;
    omitted += active.size - limit;
    remaining -= limit;
    if (limit > 0) {
      const describe = (e: Event) => (e.date === day ? e.name : `${e.name} on ${e.date}`);
      let left = limit;
      for (const previous of active) {
        report(day, "error", "time_overlap", `${describe(previous)} overlaps ${describe(event)}.`);
        if (--left === 0) break;
      }
    }
    if (!pastSelected) active.add(event);
  }
  return omitted;
}

type Stop = Event & { block: PlaceBlock };

function placeId(stop: Stop) {
  const id = stop.block.place.place_id;
  return typeof id === "string" && id.trim() ? id : undefined;
}

async function checkStops(
  ctx: AppContext,
  key: string,
  stops: (Stop | null)[],
  legs: Event[],
  selected: string | undefined,
  report: Report,
) {
  const details = new Map<string, PlaceData | undefined>();
  const routes = new Map<string, DistanceInfo | undefined>();
  let cached: TripResources["distancesBetweenPlaces"];
  let fetched = false;
  let previous: Stop | null = null;
  for (const stop of stops) {
    const prev = previous;
    previous = stop;
    if (!stop) continue;
    const id = placeId(stop);
    if ((!selected || stop.date === selected) && stop.block.startTime && !stop.block.hotel) {
      let hours = stop.block.place.opening_hours;
      if (!hours?.weekday_text?.length && id) {
        if (!details.has(id) && details.size < 4) {
          let data: PlaceData | undefined;
          try {
            data = await ctx.rest.getPlaceDetails(id);
          } catch {
            // Missing place details do not imply a closure.
          }
          details.set(id, data?.place_id === id ? data : undefined);
        }
        hours = details.get(id)?.opening_hours;
      }
      const origin = midnight(stop.date);
      const issue = hoursConflict(
        hours?.weekday_text,
        stop.date,
        stop.start - origin,
        stop.end - origin,
      );
      if (issue) report(stop.date, "warning", issue.kind, stop.name + " — " + issue.suggestion);
    }
    if (!prev || !prev.block.endTime || !stop.block.startTime || !id) continue;
    if (selected && selected !== stop.date && selected !== prev.date) continue;
    const gap = stop.start - prev.end;
    if (
      legs.some(
        (leg) =>
          Math.min(leg.start, leg.end) >= prev.end && Math.max(leg.start, leg.end) <= stop.start,
      )
    )
      continue;
    const from = placeId(prev);
    if (gap < 0 || !from || from === id || midnight(stop.date) - midnight(prev.date) > DAY)
      continue;
    const mode = modeSchema.safeParse(stop.block.travelMode ?? "driving").data;
    if (!mode) continue;
    if (!fetched) {
      fetched = true;
      try {
        cached = (await ctx.rest.getTripResources(key)).distancesBetweenPlaces;
      } catch {
        /* directions can still work */
      }
    }
    let seconds = cached?.[JSON.stringify([from, id, mode])]?.route?.duration?.value;
    let source = "saved route";
    if (seconds === undefined) {
      const pair = JSON.stringify([from, id]);
      if (!routes.has(pair) && routes.size < 4) {
        if (routes.size) await new Promise((resolve) => setTimeout(resolve, 400));
        try {
          routes.set(pair, await ctx.rest.getDistanceInfo(from, id));
        } catch {
          routes.set(pair, undefined);
        }
      }
      seconds = routes.get(pair)?.[mode]?.route?.duration?.value;
      source = "directions";
    }
    if (seconds === undefined || !Number.isFinite(seconds) || seconds <= gap * 60) continue;
    const duration = Math.ceil(seconds / 60);
    report(
      selected ?? stop.date,
      "warning",
      "short_transfer",
      `${prev.name} → ${stop.name} (${mode}, ${source} estimate): ${duration} min needed, ${gap} min available. Move arrival later by at least ${duration - gap} min or leave earlier.`,
    );
  }
}

async function analyze(ctx: AppContext, key: string, trip: TripPlan, selected?: string) {
  // Either trip bound can be absent independently on imported plans.
  const outside = (date: string) =>
    !!((trip.startDate && date < trip.startDate) || (trip.endDate && date > trip.endDate));
  let remaining = MAX_ISSUES;
  let omitted = 0;
  const groups = new Map<string, string[]>();
  const counts = { error: 0, warning: 0, info: 0 };
  const report: Report = (date, severity, kind, message) => {
    if (selected && date !== selected) return;
    if (!remaining) {
      omitted++;
      return;
    }
    remaining--;
    const key = date ?? "Trip";
    const lines = groups.get(key) ?? [];
    lines.push(`${severity} ${kind}: ${message}`);
    groups.set(key, lines);
    counts[severity]++;
  };
  const events: Event[] = [];
  const legs: Event[] = [];
  const days: { day: string; stops: (Stop | null)[] }[] = [];
  for (const section of trip.itinerary.sections) {
    const day = section.mode === "dayPlan" ? section.date : null;
    if (day && outside(day)) {
      report(day, "warning", "outside_trip", `Day ${day} is outside the trip.`);
    }
    let places = 0;
    const stops: (Stop | null)[] = [];
    if (day) days.push({ day, stops });
    if (!Array.isArray(section.blocks)) continue;
    for (const block of section.blocks) {
      // Partial snapshots may contain nulls or malformed blocks between valid bookings.
      if (!block || typeof block !== "object" || Array.isArray(block)) {
        stops.push(null);
        continue;
      }
      if (block.type !== "place" && block.type !== "note") stops.push(null);
      if (isBookingPlaceBlock(block)) {
        if (block.hotel)
          checkHotel(
            block.hotel,
            bounded(block.place?.name) || "hotel (unnamed)",
            day,
            outside,
            report,
          );
        if (!day || !isPlaceBlock(block) || typeof block.place.name !== "string") {
          stops.push(null);
          continue;
        }
        places++;
        const event = visit(block, day, report);
        stops.push(event ? { ...event, block } : null);
        if (event) events.push(event);
      } else if (isTransitBlock(block) || block.type === "flight") {
        const event = legEvent(block as TransitBlock | FlightBlock, day, outside, report);
        if (event) legs.push(event);
        if (event && event.start < event.end) events.push(event);
      }
    }
    if (day && places > BUSY_DAY_LIMIT)
      report(day, "warning", "busy_day", `${places} places scheduled.`);
  }
  omitted += checkOverlaps(events, selected, report, remaining);
  if (remaining)
    await checkStops(
      ctx,
      key,
      days.sort((a, b) => a.day.localeCompare(b.day)).flatMap(({ stops }) => stops),
      legs,
      selected,
      report,
    );
  const lines = groups.size
    ? [...groups.keys()].sort().map((key) => [key, ...groups.get(key)!].join("\n"))
    : ["No conflicts found."];
  return [
    ...lines,
    ...(omitted ? [`truncated: ${omitted} more issues omitted.`] : []),
    LIMITS,
    `Summary: ${counts.error} errors, ${counts.warning} warnings, ${counts.info} info`,
  ].join("\n");
}

export async function checkConflicts(ctx: AppContext, args: { trip_key: string; day?: string }) {
  try {
    const snapshot = await ctx.tripCache.read(args.trip_key);
    // Normalize copies for both day resolution and analysis. Blocks remain read-only.
    const sections = snapshot.itinerary.sections.filter(Boolean).map((section) => ({
      ...section,
      date: calendarDate(section.date),
    }));
    const trip = {
      ...snapshot,
      startDate: calendarDate(snapshot.startDate) ?? "",
      endDate: calendarDate(snapshot.endDate) ?? "",
      itinerary: { ...snapshot.itinerary, sections },
    };

    const selected = args.day === undefined ? undefined : resolveDay(trip, args.day).date!;
    const text = await analyze(ctx, args.trip_key, trip, selected);
    return { content: [{ type: "text" as const, text }] };
  } catch (err) {
    const text =
      err instanceof WanderlogError
        ? err.toUserMessage()
        : `Unexpected error: ${(err as Error).message}`;
    return { content: [{ type: "text" as const, text: text.slice(0, 1000) }], isError: true };
  }
}

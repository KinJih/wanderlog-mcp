import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogAuthError, WanderlogError, WanderlogValidationError } from "../errors.js";
import { resolveListedDay } from "../resolvers/day.js";
import { resolvePlaceRef } from "../resolvers/place-ref.js";
import { isPlaceBlock, type PlaceBlock, type TripPlan } from "../types.js";
import { weeklyOpeningWindows } from "./conflict-hours.js";
import { modeSchema } from "./get-travel-times.js";
import {
  buildOptimizationMatrix,
  type OptimizationStop as MatrixStop,
} from "./optimization-matrix.js";
import {
  optimizeSchedule,
  type OptimizationDay,
  type OptimizationStop,
  type ScheduleIssue,
} from "./optimization-solver.js";
import {
  approvalSnapshot,
  createOptimizationApproval,
  optimizationDigest,
} from "./optimization-approval.js";
import { planOptimizationOps } from "./optimization-ops.js";
import { reserveBookedTimes } from "./optimization-reservations.js";
import { isValidDate, localClockMinutes } from "./shared.js";

const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const reference = z.string().trim().min(1).max(120);
const duration = z.number().int().min(1).max(1440);
const stopInput = z.strictObject({
  place: reference.describe("An existing place name, optionally qualified with a day or ordinal."),
  duration_minutes: duration.optional(),
  fixed: z.boolean().optional().describe("Preserve the date and saved start time."),
});
const breakInput = z.strictObject({
  name: reference,
  start: clock,
  end: clock.describe("An earlier end is on the following day."),
  duration_minutes: duration,
});
const dayInput = z.strictObject({
  day: reference,
  start: clock.default("09:00"),
  end: clock.default("21:00").describe("An earlier end is on the following day."),
  first_place: reference.optional(),
  last_place: reference.optional(),
  max_stops: z.number().int().min(0).max(16).optional(),
  max_active_minutes: duration.optional(),
  max_walking_meters: z.number().int().min(0).max(100_000).optional(),
  breaks: z
    .array(breakInput)
    .max(4)
    .optional()
    .describe(
      "Meal windows or fixed reservations. For a fixed interval, set its duration to the full window.",
    ),
});

export const optimizeItineraryInputSchema = z.strictObject({
  trip_key: z.string().min(1).max(128),
  days: z.array(dayInput).min(1).max(7),
  mode: modeSchema.optional(),
  stops: z.array(stopInput).max(16).optional(),
  allow_day_changes: z.boolean().default(false),
});

export const optimizeItineraryDescription =
  "Propose a read-only schedule for up to seven selected days and sixteen existing stops. Compare saved and proposed order, local times and travel data. Supply fixed reservation windows and time constraints; timed stops stay fixed unless explicitly made flexible. Weekly hours and available travel data guide a bounded deterministic search. When a current live proposal can be applied, returns a single-use approval token. Show the proposal and obtain explicit approval before applying.";

export type OptimizationInput = z.input<typeof optimizeItineraryInputSchema>;
const DAY = 1440;

function publicLabel(value: string, trip: TripPlan) {
  let clean = value.replace(/(?:https?:\/\/|(?:www\.)?wanderlog\.com\/)\S+/gi, "[link]");
  for (const key of [trip.key, trip.editKey, trip.viewKey, trip.suggestKey]) {
    if (key) clean = clean.replaceAll(key, "[private reference]");
  }
  return clean.replace(/\s+/g, " ").trim().slice(0, 120);
}

function minutes(value: string) {
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}

function endMinute(start: number, end: number) {
  return end < start ? end + DAY : end;
}

function openingWindows(block: PlaceBlock, dates: string[]) {
  return Object.fromEntries(
    dates.map((date) => {
      const hours = weeklyOpeningWindows(block.place.opening_hours?.weekday_text, date);
      if (!hours) return [date, undefined];
      const windows: { startMinute: number; endMinute: number }[] = [];
      for (const [startMinute, endMinute] of hours.windows.sort(([a], [b]) => a - b)) {
        const last = windows.at(-1);
        if (last && startMinute <= last.endMinute)
          last.endMinute = Math.max(last.endMinute, endMinute);
        else windows.push({ startMinute, endMinute });
      }
      return [date, windows];
    }),
  );
}

const issueMessages: Record<ScheduleIssue["code"], string> = {
  invalid_scope: "The day, break or stop constraints are invalid or exceed the planning limits.",
  fixed_endpoint: "A fixed first or last stop conflicts with the order or another constraint.",
  fixed_time: "A stop cannot be reached before its fixed time.",
  opening_hours: "The visit cannot fit in an available opening-hours interval.",
  missing_travel: "A leg has neither a usable route nor coordinates for an estimate.",
  walk_limit: "The walking route exceeds the day's distance limit.",
  walking_distance_unknown: "A hard walking limit requires known route distances.",
  daily_load: "The day would exceed its stop count or active time limit.",
  day_window: "The visit would fall outside the available local hours.",
  break_window: "A meal break or booking cannot fit in its requested interval.",
  search_limit:
    "The search budget was exhausted. A better or feasible route may remain unexplored.",
  no_feasible_plan: "No schedule satisfies all of the selected constraints.",
};

function result(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

export async function planItineraryOptimization(
  ctx: AppContext,
  trip: TripPlan,
  raw: OptimizationInput,
) {
  const input = optimizeItineraryInputSchema.parse(raw);
  const selected = input.days.map((day) => {
    try {
      return { day, section: resolveListedDay(trip, day.day) };
    } catch (error) {
      if (!(error instanceof WanderlogValidationError)) throw error;
      throw new WanderlogValidationError(
        "Choose a unique day number or calendar date listed in the trip.",
      );
    }
  });
  selected.sort((a, b) => (a.section.date ?? "").localeCompare(b.section.date ?? ""));
  const dates = selected.map(({ section }) => section.date!);
  if (dates.some((date) => !date || !isValidDate(date)) || new Set(dates).size !== dates.length)
    throw new WanderlogValidationError("Choose distinct day sections with valid calendar dates.");

  const places = new Map<PlaceBlock, { id: string; date: string; blockIndex: number }>();
  for (const { section } of selected) {
    section.blocks.forEach((block, blockIndex) => {
      if (block && isPlaceBlock(block)) {
        places.set(block, { id: String(places.size + 1), date: section.date!, blockIndex });
      }
    });
  }
  if (places.size < 1 || places.size > 16)
    throw new WanderlogValidationError("Choose days containing between one and sixteen places.");

  function resolvePlace(ref: string) {
    const found = resolvePlaceRef(trip, ref, { checkOrdinalNames: true });
    if (
      found.kind !== "unique" ||
      !isPlaceBlock(found.match.block) ||
      !places.has(found.match.block)
    )
      throw new WanderlogValidationError(
        "Each place reference must identify exactly one place on the selected days.",
      );
    return found.match.block;
  }

  const overrides = new Map<PlaceBlock, NonNullable<OptimizationInput["stops"]>[number]>();
  for (const override of input.stops ?? []) {
    const block = resolvePlace(override.place);
    if (overrides.has(block))
      throw new WanderlogValidationError(
        "A place may have only one set of optimization constraints.",
      );
    overrides.set(block, override);
  }

  const stops: OptimizationStop[] = [];
  const matrixStops: MatrixStop[] = [];
  const display = new Map<string, string>();
  for (const [block, { id, date }] of places) {
    const override = overrides.get(block);
    const name = publicLabel(block.place.name || "Unnamed place", trip);
    const start = localClockMinutes(block.startTime);
    const end = localClockMinutes(block.endTime);
    if (
      (block.startTime != null && start === undefined) ||
      (block.endTime != null && end === undefined) ||
      (start !== undefined && start === end) ||
      (start === undefined && end !== undefined)
    )
      throw new WanderlogValidationError(
        `Correct the incomplete or invalid saved time for ${name} before optimizing.`,
      );
    const savedDuration =
      start !== undefined && end !== undefined ? endMinute(start, end) - start : undefined;
    const fixed = !!block.hotel || (override?.fixed ?? start !== undefined);
    if (
      fixed &&
      savedDuration !== undefined &&
      override?.duration_minutes !== undefined &&
      savedDuration !== override.duration_minutes
    )
      throw new WanderlogValidationError(
        `The duration override conflicts with the fixed booking or saved time for ${name}.`,
      );
    const mode = modeSchema.safeParse(block.travelMode);
    display.set(id, name);
    const windows = openingWindows(block, dates);
    stops.push({
      id,
      date,
      fixed,
      startMinute: start,
      savedEndMinute:
        start !== undefined && savedDuration !== undefined ? start + savedDuration : undefined,
      openingWindows: windows,
      durationMinutes: override?.duration_minutes ?? savedDuration ?? 60,
    });
    matrixStops.push({
      id,
      placeId: block.place.place_id,
      location: block.place.geometry?.location,
      mode: mode.data,
    });
  }

  const days: OptimizationDay[] = selected.map(({ day, section }) => {
    const date = section.date!;
    function endpoint(ref: string | undefined) {
      if (ref === undefined) return;
      const place = places.get(resolvePlace(ref))!;
      if (place.date !== date)
        throw new WanderlogValidationError(
          "A fixed first or last place must be on its selected day.",
        );
      return place.id;
    }
    const startMinute = minutes(day.start);
    return {
      date,
      startMinute,
      endMinute: endMinute(startMinute, minutes(day.end)),
      startStopId: endpoint(day.first_place),
      endStopId: endpoint(day.last_place),
      maxStops: day.max_stops,
      maxActiveMinutes: day.max_active_minutes,
      maxWalkingMeters: day.max_walking_meters,
      breaks:
        day.breaks?.map((entry) => ({
          name: publicLabel(entry.name, trip),
          startMinute: minutes(entry.start),
          endMinute: endMinute(minutes(entry.start), minutes(entry.end)),
          durationMinutes: entry.duration_minutes,
        })) ?? [],
    };
  });
  const bookingWarnings = reserveBookedTimes(
    trip,
    days,
    new Set(selected.map(({ section }) => section)),
  );
  const matrix = await buildOptimizationMatrix(ctx, input.trip_key, matrixStops, input.mode);
  const plan = optimizeSchedule({ days, stops, matrix, allowDayChanges: input.allow_day_changes });
  return {
    plan,
    places,
    display,
    selected,
    fixedIds: new Set(stops.filter((stop) => stop.fixed).map(({ id }) => id)),
    bookingWarnings,
    lookupCount: matrix.lookupCount,
  };
}

export async function optimizeItinerary(ctx: AppContext, input: OptimizationInput) {
  let trip: TripPlan;
  try {
    trip = await ctx.tripCache.read(input.trip_key);
  } catch (error) {
    if (error instanceof WanderlogAuthError) throw new WanderlogAuthError();
    throw new WanderlogError(
      "Could not read the selected Wanderlog trip. Check the trip selection and access.",
      "optimization_trip_unavailable",
    );
  }
  const live = ctx.tripCache.peekSubscribed(input.trip_key);
  const snapshot = live?.snapshot === trip ? approvalSnapshot(live) : undefined;
  const resolved = await planItineraryOptimization(ctx, trip, input);
  const { plan, display, bookingWarnings, lookupCount } = resolved;
  let approvalToken: string | undefined;
  let approvalStatus =
    "A feasible change and a current live snapshot are required to issue an approval.";
  const current = ctx.tripCache.peekSubscribed(input.trip_key);
  if (
    plan.after &&
    typeof ctx.userId === "number" &&
    current &&
    snapshot === approvalSnapshot(current)
  ) {
    try {
      const { ops } = planOptimizationOps(trip, resolved);
      if (ops.length) {
        const intent = optimizationDigest([ctx.userId, optimizeItineraryInputSchema.parse(input)]);
        approvalToken = createOptimizationApproval(intent, snapshot, ops);
        approvalStatus =
          "Ask the user to approve the exact proposal. Within 10 minutes call wanderlog_apply_itinerary_optimization with the same inputs and approval_token.";
      } else approvalStatus = "The proposal requires no itinerary changes.";
    } catch (error) {
      if (!(error instanceof WanderlogValidationError)) throw error;
      approvalStatus = error.message;
    }
  }
  return result({
    ...plan,
    approval_status: approvalStatus,
    ...(approvalToken ? { approval_token: approvalToken } : {}),
    issues: plan.issues.map((issue) => ({ ...issue, message: issueMessages[issue.code] })),
    stops: Object.fromEntries(display),
    directionsLookups: lookupCount,
    clock: "Minutes since local midnight. Values at or above 1440 are on the following day.",
    assumptions: [
      ...bookingWarnings,
      "Weekly opening hours can differ on holidays. Check missing hours and reservations.",
      "The before schedule lists saved times only. Both orders use the selected routing mode policy.",
      "Search favors shorter travel, fewer estimated legs, known opening hours, a more even daily workload, then fewer date changes.",
      "Apply changes flexible place order and times. Route mode overrides and meal breaks are planning constraints. Fixed places retain their saved fields.",
      "Stops with no saved duration or requested duration use 60 minutes.",
      "Wanderlog routes are estimates without live traffic. Estimated legs use straight-line assumptions.",
    ],
  });
}

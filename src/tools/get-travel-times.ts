// Adapted from ajivatthamaka/wanderlog-mcp commit ee69ae2 (MIT)
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogAuthError, WanderlogError, WanderlogValidationError } from "../errors.js";
import { resolveDay } from "../resolvers/day.js";
import { resolvePlaceRef } from "../resolvers/place-ref.js";
import {
  isPlaceBlock,
  type Block,
  type DistanceInfo,
  type DistanceRoute,
  type PlaceGeometry,
  type TripPlan,
  type TripResources,
} from "../types.js";
import { isValidDate } from "./shared.js";

const MAX_SKIPPED = 10;
const MAX_OUTPUT = 8000;
const MAX_LEGS = 15;
export const LOOKUP_SPACING_MS = 400;
export const modeSchema = z.enum(["driving", "walking", "transit"]);
const savedMode = modeSchema.catch("driving");

export const getTravelTimesInputSchema = {
  trip_key: z.string().min(1),
  day: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("A day such as 'day 2', 'May 4', or '2026-05-04'."),
  from: z.string().trim().min(1).optional().describe("Starting place in the trip, used with 'to'."),
  to: z.string().trim().min(1).optional().describe("Destination in the trip."),
  mode: modeSchema.optional().describe("Defaults to the destination's travel mode or driving."),
  include_hotel: z
    .boolean()
    .default(true)
    .describe("Include morning and evening hotels for a day."),
};

export const getTravelTimesDescription =
  "Read-only travel times and distances for up to 15 consecutive legs of a day, or one from/to pair. Uses Wanderlog routes without live traffic and labels straight-line estimates separately.";

type Stop = {
  id: string | undefined;
  label: string;
  location: PlaceGeometry["location"] | undefined;
  mode: keyof DistanceInfo;
};

function inline(value: string) {
  const text = value.replace(/\s+/gu, " ").trim();
  return text.length > 60 ? text.slice(0, 59) + "…" : text;
}

function resolveBlock(trip: TripPlan, ref: string): Block {
  const result = resolvePlaceRef(trip, ref);
  if (result.kind === "ambiguous") {
    throw new WanderlogValidationError(
      `Multiple places match "${inline(ref)}". Specify a day or ordinal.`,
    );
  }
  if (result.kind === "none")
    throw new WanderlogValidationError(`No place matching "${inline(ref)}" in this trip.`);
  return result.match.block;
}

function dayBlocks(trip: TripPlan, day: string, includeHotel: boolean) {
  const section = resolveDay(trip, day);
  const date = section.date!.slice(0, 10);
  const blocks = [...section.blocks];
  if (includeHotel) {
    let start, end;
    for (const s of trip.itinerary.sections) {
      if (s.type !== "hotels") continue;
      for (const block of s.blocks) {
        if (!block || !isPlaceBlock(block) || !block.hotel) continue;
        const arrival = block.hotel.checkIn?.slice(0, 10);
        const departure = block.hotel.checkOut?.slice(0, 10);
        if (!arrival || !departure || !isValidDate(arrival) || !isValidDate(departure)) continue;
        if (arrival < date && date <= departure) start ??= block;
        if (arrival <= date && date < departure) end ??= block;
      }
    }
    if (start) blocks.unshift(start);
    if (end) blocks.push(end);
  }
  return { title: `Travel times for ${inline(date)}`, blocks };
}

export function validTravelLocation(location: PlaceGeometry["location"] | undefined) {
  return location &&
    Number.isFinite(location.lat) &&
    Math.abs(location.lat) <= 90 &&
    Number.isFinite(location.lng) &&
    Math.abs(location.lng) <= 180
    ? location
    : undefined;
}

function usableStops(blocks: Block[], lines: string[]) {
  const stops: Stop[] = [];
  let skipped = 0;
  function skip(message: string) {
    if (++skipped <= MAX_SKIPPED) lines.push(message);
  }
  for (const block of blocks) {
    if (!block) {
      skip("Skipped empty block (not a place).");
      continue;
    }
    if (!isPlaceBlock(block)) {
      skip(`Skipped ${inline(block.type)} block #${inline(String(block.id))} (not a place).`);
      continue;
    }
    const { name, place_id, geometry } = block.place;
    const id = typeof place_id === "string" && place_id.trim() ? place_id : undefined;
    const label = inline(name || `Place #${block.id}`) + (block.hotel ? " (hotel)" : "");
    const validLocation = validTravelLocation(geometry?.location);
    if (!id && !validLocation) {
      skip(`Skipped ${label} (missing place_id and missing or invalid coordinates).`);
    } else if (!id || stops.at(-1)?.id !== id) {
      stops.push({ id, label, location: validLocation, mode: savedMode.parse(block.travelMode) });
    }
  }
  if (skipped > MAX_SKIPPED) lines.push(`(${skipped - MAX_SKIPPED} more skipped)`);
  return stops;
}

export function straightLineKilometers(a: PlaceGeometry["location"], b: PlaceGeometry["location"]) {
  const rad = Math.PI / 180;
  const hav =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(Math.min(1, hav)));
}

function estimate(from: Stop, to: Stop) {
  if (!from.location || !to.location) return "no coordinates for an estimate.";
  const km = straightLineKilometers(from.location, to.location);
  return `ESTIMATE (straight-line, not a route): ${km.toFixed(2)} km, ~${Math.ceil((km / 4.8) * 60)} min walking at about 4.8 km/h. Actual routes are longer.`;
}

export function usableRoute(info: DistanceRoute | null | undefined) {
  const route = info?.route;
  const duration = route?.duration;
  if (!duration || !Number.isFinite(duration.value) || duration.value < 0) return;
  const distance = route?.distance;
  return {
    duration,
    distance:
      distance && Number.isFinite(distance.value) && distance.value >= 0 ? distance : undefined,
  };
}

function failureReason(err: unknown) {
  if (err instanceof WanderlogAuthError) throw err;
  // REST error messages can contain the entire encoded request.
  return err instanceof WanderlogError
    ? inline(err.code.replaceAll("_", " "))
    : "directions unavailable";
}

function textResult(text: string) {
  const note = "\n[Output truncated]";
  if (text.length > MAX_OUTPUT) text = text.slice(0, MAX_OUTPUT - note.length) + note;
  return { content: [{ type: "text" as const, text }] };
}

export async function getTravelTimes(
  ctx: AppContext,
  args: {
    trip_key: string;
    day?: string;
    from?: string;
    to?: string;
    mode?: keyof DistanceInfo;
    include_hotel?: boolean;
  },
) {
  try {
    const { day, from, to, trip_key } = args;
    if (day !== undefined ? !day || from !== undefined || to !== undefined : !from || !to) {
      throw new WanderlogValidationError("Pass either 'day' or both 'from' and 'to'.");
    }
    const trip = await ctx.tripCache.read(trip_key);
    const { title, blocks } = day
      ? dayBlocks(trip, day, args.include_hotel ?? true)
      : { title: "Travel times", blocks: [resolveBlock(trip, from!), resolveBlock(trip, to!)] };
    const lines = [title];
    const stops = usableStops(blocks, lines);
    if (stops.length < 2) {
      lines.push(
        "Fewer than two usable stops after skipping consecutive duplicates and unavailable locations.",
      );
      return textResult(lines.join("\n"));
    }

    lines.push(
      "Wanderlog route data (Google-based routing, typical conditions, no live traffic) may be missing or rough in some regions.",
    );
    let cached: TripResources["distancesBetweenPlaces"];
    try {
      cached = (await ctx.rest.getTripResources(trip_key)).distancesBetweenPlaces;
    } catch (err) {
      lines.push(`Cached routes unavailable (${failureReason(err)}). Trying directions.`);
    }
    const count = Math.min(stops.length - 1, MAX_LEGS);
    let lookups = 0,
      seconds = 0,
      routed = 0;
    for (let i = 1; i <= count; i++) {
      const a = stops[i - 1]!,
        b = stops[i]!;
      const mode = args.mode ?? b.mode;
      const leg = `${i}. ${a.label} → ${b.label} (${inline(mode)})`;
      if (!a.id || !b.id) {
        lines.push(`${leg}: no route data (missing place_id)`, estimate(a, b));
        continue;
      }
      let route = usableRoute(cached?.[JSON.stringify([a.id, b.id, mode])]);
      let failure = "";
      if (!route) {
        if (lookups++ > 0) await new Promise((resolve) => setTimeout(resolve, LOOKUP_SPACING_MS));
        try {
          route = usableRoute((await ctx.rest.getDistanceInfo(a.id, b.id))[mode]);
        } catch (err) {
          failure = ` (lookup failed) - ${failureReason(err)}`;
        }
      }
      if (!route) {
        lines.push(`${leg}: no route data${failure}`, estimate(a, b));
        continue;
      }
      const duration =
        inline(route.duration.text || "") || `~${Math.ceil(route.duration.value / 60)} min`;
      const distance =
        inline(route.distance?.text || "") ||
        (route.distance ? `${route.distance.value / 1000} km` : "distance unavailable");
      lines.push(`${leg}: ${duration} (${distance})`);
      seconds += route.duration.value;
      routed++;
    }
    if (routed)
      lines.push(
        `Total route time: ~${Math.round(seconds / 60)} min (${routed} of ${count} legs).`,
      );
    if (routed < count) lines.push("Straight-line estimates are excluded from route totals.");
    if (stops.length - 1 > count) lines.push(`Only the first ${count} legs were measured.`);
    return textResult(lines.join("\n"));
  } catch (err) {
    return {
      ...textResult(
        err instanceof WanderlogError
          ? inline(err.toUserMessage())
          : "Unable to load travel times.",
      ),
      isError: true,
    };
  }
}

import type { AppContext } from "../context.js";
import { WanderlogAuthError, WanderlogValidationError } from "../errors.js";
import type { DistanceInfo, PlaceGeometry, TripResources } from "../types.js";
import {
  LOOKUP_SPACING_MS,
  straightLineKilometers,
  usableRoute,
  validTravelLocation,
} from "./get-travel-times.js";

type Mode = keyof DistanceInfo;

export const MAX_OPTIMIZATION_STOPS = 48;
const MAX_LOOKUPS = 15;
const ESTIMATE_KMH: Record<Mode, number> = { driving: 30, walking: 4.8, transit: 20 };

export type OptimizationStop = {
  id: string;
  placeId?: string;
  location?: PlaceGeometry["location"];
  mode?: Mode;
};

export type OptimizationLeg = { mode: Mode } & (
  | { source: "known" | "estimated"; minutes: number; distanceMeters?: number }
  | { source: "missing"; reason: string }
);

export type OptimizationMatrix = {
  lookupCount: number;
  get(fromId: string, toId: string): OptimizationLeg;
};

function placeId(stop: OptimizationStop) {
  return typeof stop.placeId === "string" && stop.placeId.trim() ? stop.placeId : undefined;
}

function estimate(from: OptimizationStop, to: OptimizationStop, mode: Mode, reason: string) {
  const a = validTravelLocation(from.location);
  const b = validTravelLocation(to.location);
  if (!a || !b) {
    return {
      mode,
      source: "missing" as const,
      reason: `${reason} Coordinates unavailable or invalid.`,
    };
  }
  const km = straightLineKilometers(a, b);
  return {
    mode,
    source: "estimated" as const,
    minutes: Math.ceil((km / ESTIMATE_KMH[mode]) * 60),
    distanceMeters: Math.ceil(km * 1000),
  };
}

export async function buildOptimizationMatrix(
  ctx: AppContext,
  tripKey: string,
  stops: readonly OptimizationStop[],
  mode?: Mode,
): Promise<OptimizationMatrix> {
  if (stops.length > MAX_OPTIMIZATION_STOPS) {
    throw new WanderlogValidationError(`Select at most ${MAX_OPTIMIZATION_STOPS} routing stops.`);
  }
  if (new Set(stops.map((stop) => stop.id)).size !== stops.length) {
    throw new WanderlogValidationError("Optimization routing stops must have distinct identities.");
  }

  const ids = new Set(stops.map(placeId).filter((id) => id !== undefined));
  let cached: TripResources["distancesBetweenPlaces"];
  let cacheFailed = false;
  if (ids.size > 1) {
    try {
      cached = (await ctx.rest.getTripResources(tripKey)).distancesBetweenPlaces;
    } catch (error) {
      if (error instanceof WanderlogAuthError) throw error;
      cacheFailed = true;
    }
  }

  const key = (fromId: string, toId: string) => JSON.stringify([fromId, toId]);
  const legs = new Map<string, OptimizationLeg>();
  const lookups = new Map<string, DistanceInfo | null>();
  let lookupCount = 0;

  async function leg(from: OptimizationStop, to: OptimizationStop): Promise<OptimizationLeg> {
    const legMode = mode ?? to.mode ?? "driving";
    const a = placeId(from);
    const b = placeId(to);
    if (from === to || (a && a === b)) {
      return { mode: legMode, source: "known", minutes: 0, distanceMeters: 0 };
    }
    if (!a || !b) return estimate(from, to, legMode, "Missing routing place identifier.");

    let route = usableRoute(cached?.[JSON.stringify([a, b, legMode])]);
    let reason = "No Wanderlog route for this mode.";
    if (!route || (legMode === "walking" && !route.distance)) {
      const pair = key(a, b);
      if (!lookups.has(pair) && lookupCount < MAX_LOOKUPS) {
        if (lookupCount++) {
          await new Promise((resolve) => setTimeout(resolve, LOOKUP_SPACING_MS));
        }
        try {
          lookups.set(pair, await ctx.rest.getDistanceInfo(a, b));
        } catch (error) {
          if (error instanceof WanderlogAuthError) throw error;
          lookups.set(pair, null);
        }
      }
      const info = lookups.get(pair);
      const fetched = usableRoute(info?.[legMode]);
      if (fetched?.distance || !route) route = fetched;
      if (info === undefined) reason = "Directions lookup budget exhausted.";
      if (info === null) reason = "Directions lookup failed.";
      if (cacheFailed) reason = `Cached routes unavailable. ${reason}`;
    }
    if (!route) return estimate(from, to, legMode, reason);
    return {
      mode: legMode,
      source: "known",
      minutes: Math.ceil(route.duration.value / 60),
      distanceMeters: route.distance?.value,
    };
  }

  // Spend the lookup budget first on the baseline, then on nearby alternatives.
  for (let offset = 0; offset < stops.length; offset++) {
    for (let start = 0; start + offset < stops.length; start++) {
      const from = stops[start]!;
      const to = stops[start + offset]!;
      legs.set(key(from.id, to.id), await leg(from, to));
    }
    if (offset === 0) continue;
    for (let start = 0; start + offset < stops.length; start++) {
      const from = stops[start + offset]!;
      const to = stops[start]!;
      legs.set(key(from.id, to.id), await leg(from, to));
    }
  }

  return {
    lookupCount,
    get(fromId, toId) {
      const result = legs.get(key(fromId, toId));
      if (!result) throw new WanderlogValidationError("Unknown optimization routing stop.");
      return result;
    },
  };
}

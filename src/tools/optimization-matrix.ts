import type { AppContext } from "../context.js";
import { WanderlogAuthError, WanderlogValidationError } from "../errors.js";
import type { DistanceInfo, PlaceGeometry, TripResources } from "../types.js";
import { straightLineKilometers, usableRoute, validTravelLocation } from "./get-travel-times.js";
import { directionsScheduler, readOptimizationResources } from "./optimization-reads.js";

type Mode = keyof DistanceInfo;

export const MAX_OPTIMIZATION_STOPS = 48;
const MAX_LOOKUPS = 15;
const PHASE_MS = 9_000;
const ESTIMATE_KMH: Record<Mode, number> = { driving: 30, walking: 4.8, transit: 20 };

export type OptimizationStop = {
  id: string;
  date?: string;
  placeId?: string;
  location?: PlaceGeometry["location"];
  mode?: Mode;
};

export type OptimizationLeg = { mode: Mode } & (
  | { source: "known" | "estimated"; minutes: number; distanceMeters?: number }
  | { source: "missing"; reason: string }
);

export type OptimizationMatrix = {
  readonly lookupCount: number;
  unqueried(fromId: string, toId: string): boolean;
  verify(pairs: readonly { fromId: string; toId: string }[]): Promise<boolean>;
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
      const resources = await readOptimizationResources(ctx, tripKey);
      cached = resources.distancesBetweenPlaces;
    } catch (error) {
      if (error instanceof WanderlogAuthError) throw error;
      cacheFailed = true;
    }
  }

  const key = (fromId: string, toId: string) => JSON.stringify([fromId, toId]);
  const legs = new Map<string, OptimizationLeg>();
  // Absent means unqueried, null means transport failure, and an empty
  // response means directions were unavailable for this pair.
  const lookups = new Map<string, DistanceInfo | null>();
  let lookupCount = 0;

  type Pair = [OptimizationStop, OptimizationStop];
  const pairs: Pair[] = [];
  for (let offset = 0; offset < stops.length; offset++) {
    for (const reverse of offset ? [false, true] : [false]) {
      for (let i = 0; i + offset < stops.length; i++) {
        const a = stops[i]!;
        const b = stops[i + offset]!;
        pairs.push(reverse ? [b, a] : [a, b]);
      }
    }
  }
  // Never spend a baseline slot on the transition between two days.
  pairs.sort(([a, b], [c, d]) => Number(a.date !== b.date) - Number(c.date !== d.date));

  function cachedRoute(a: string, b: string, mode: Mode) {
    return usableRoute(cached?.[JSON.stringify([a, b, mode])]);
  }

  const scheduler = directionsScheduler(ctx);
  async function fetchPairs(requested: Pair[], limit: number, deadline: number) {
    const queue = new Map<string, [string, string]>();
    for (const [from, to] of requested) {
      const a = placeId(from);
      const b = placeId(to);
      if (!a || !b || a === b || lookups.has(key(a, b))) continue;
      const legMode = mode ?? to.mode ?? "driving";
      const route = cachedRoute(a, b, legMode);
      if (route && (legMode !== "walking" || route.distance)) continue;
      queue.set(key(a, b), [a, b]);
      if (queue.size >= limit) break;
    }

    const work = queue.entries();
    let stopped = false;
    async function worker() {
      for (const [pair, [a, b]] of work) {
        if (stopped || Date.now() >= deadline) return;
        try {
          const info = await scheduler.get(a, b, deadline, () => stopped);
          if (!info) return;
          lookupCount++;
          lookups.set(pair, info);
        } catch (error) {
          if (error instanceof WanderlogAuthError) {
            stopped = true;
            throw error;
          }
          lookupCount++;
          lookups.set(pair, null);
        }
      }
    }
    await Promise.all([worker(), worker(), worker()]);
  }

  function leg(from: OptimizationStop, to: OptimizationStop): OptimizationLeg {
    const legMode = mode ?? to.mode ?? "driving";
    const a = placeId(from);
    const b = placeId(to);
    if (from === to || (a && a === b)) {
      return { mode: legMode, source: "known", minutes: 0, distanceMeters: 0 };
    }
    if (!a || !b) return estimate(from, to, legMode, "Missing routing place identifier.");

    let route = cachedRoute(a, b, legMode);
    let reason = "No Wanderlog route for this mode.";
    if (!route || (legMode === "walking" && !route.distance)) {
      const pair = key(a, b);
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

  function refresh() {
    for (const [from, to] of pairs) legs.set(key(from.id, to.id), leg(from, to));
  }

  await fetchPairs(pairs, MAX_LOOKUPS, Date.now() + PHASE_MS);
  refresh();
  const byId = new Map(stops.map((stop) => [stop.id, stop]));
  const initialCount = lookupCount;
  let verificationDeadline: number | undefined;
  return {
    get lookupCount() {
      return lookupCount;
    },
    unqueried(fromId, toId) {
      const a = placeId(byId.get(fromId)!);
      const b = placeId(byId.get(toId)!);
      const leg = legs.get(key(fromId, toId))!;
      return (
        !!a &&
        !!b &&
        a !== b &&
        !lookups.has(key(a, b)) &&
        (leg.source !== "known" || (leg.mode === "walking" && leg.distanceMeters === undefined))
      );
    },
    async verify(requested) {
      verificationDeadline ??= Date.now() + PHASE_MS;
      const remaining = MAX_LOOKUPS - (lookupCount - initialCount);
      if (remaining <= 0 || Date.now() >= verificationDeadline) return false;
      const previous = lookupCount;
      await fetchPairs(
        requested.map(({ fromId, toId }) => [byId.get(fromId)!, byId.get(toId)!]),
        remaining,
        verificationDeadline,
      );
      if (lookupCount === previous) return false;
      refresh();
      return true;
    },
    get(fromId, toId) {
      const result = legs.get(key(fromId, toId));
      if (!result) throw new WanderlogValidationError("Unknown optimization routing stop.");
      return result;
    },
  };
}

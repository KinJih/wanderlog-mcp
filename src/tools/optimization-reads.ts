import type { AppContext } from "../context.js";
import type { DistanceInfo, TripPlan, TripResources } from "../types.js";
import { LOOKUP_SPACING_MS } from "./get-travel-times.js";

const MAX_PENDING = 64;
const MAX_ACTIVE = 3;
const ROUTE_TIMEOUT_MS = 3_000;

async function bounded<T>(request: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Optimization read timed out.")), timeoutMs);
  });
  try {
    return await Promise.race([request, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// Each read kind has its own capacity. TripCache also serves non-optimization
// callers, so bound the preview's wait without aborting a shared subscription.
function sharedRead<T>(
  timeoutMs: number,
  read: (ctx: AppContext, key: string, timeoutMs: number) => Promise<T>,
) {
  const pending = new WeakMap<AppContext, Map<string, Promise<T>>>();
  return async (ctx: AppContext, key: string): Promise<T> => {
    let requests = pending.get(ctx);
    if (!requests) {
      requests = new Map();
      pending.set(ctx, requests);
    }
    const existing = requests.get(key);
    // Each preview gets its own deadline for the shared read.
    if (existing) return bounded(existing, timeoutMs);
    if (requests.size >= MAX_PENDING) throw new Error("Too many pending optimization reads.");

    const request = read(ctx, key, timeoutMs);
    requests.set(key, request);
    try {
      return await bounded(request, timeoutMs);
    } finally {
      requests.delete(key);
    }
  };
}

export const readOptimizationTrip = sharedRead<TripPlan>(10_000, (ctx, key) =>
  ctx.tripCache.read(key),
);
export const readOptimizationResources = sharedRead<TripResources>(3_000, (ctx, key, timeoutMs) =>
  ctx.rest.getTripResources(key, { timeoutMs }),
);

class DirectionsScheduler {
  constructor(private readonly ctx: AppContext) {}

  private readonly queue = new Set<() => void>();
  private readonly pending = new Map<string, Promise<DistanceInfo | undefined>>();
  private active = 0;
  private nextStart = 0;
  private timer?: NodeJS.Timeout;

  // FIFO admission. A matrix queues at most three pairs at a time.
  private pump() {
    if (this.timer || this.active >= MAX_ACTIVE) return;
    const next = this.queue.values().next().value;
    if (!next) return;
    const wait = this.nextStart - Date.now();
    if (wait > 0) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.pump();
      }, wait);
      return;
    }
    this.queue.delete(next);
    next();
  }

  async get(a: string, b: string, deadline: number, cancelled: () => boolean) {
    const key = JSON.stringify([a, b]);
    const existing = this.pending.get(key);
    if (existing) return bounded(existing, deadline - Date.now());
    if (this.pending.size >= MAX_PENDING) return;

    const request = new Promise<DistanceInfo | undefined>((resolve) => {
      const expire = () => {
        this.queue.delete(start);
        if (!this.queue.size) {
          clearTimeout(this.timer);
          this.timer = undefined;
        }
        resolve(undefined);
      };
      const start = () => {
        clearTimeout(timer);
        const timeoutMs = Math.min(ROUTE_TIMEOUT_MS, deadline - Date.now());
        if (timeoutMs <= 0 || cancelled()) return expire();
        this.active++;
        this.nextStart = Date.now() + LOOKUP_SPACING_MS;
        const read = Promise.resolve().then(() =>
          this.ctx.rest.getDistanceInfo(a, b, { timeoutMs }),
        );
        resolve(
          bounded(read, timeoutMs).finally(() => {
            this.active--;
            this.pump();
          }),
        );
        this.pump();
      };
      const timer = setTimeout(expire, deadline - Date.now());
      this.queue.add(start);
      this.pump();
    });
    this.pending.set(key, request);
    try {
      return await request;
    } finally {
      this.pending.delete(key);
      this.pump();
    }
  }
}

const schedulers = new WeakMap<AppContext, DirectionsScheduler>();
export function directionsScheduler(ctx: AppContext) {
  let scheduler = schedulers.get(ctx);
  if (!scheduler) {
    scheduler = new DirectionsScheduler(ctx);
    schedulers.set(ctx, scheduler);
  }
  return scheduler;
}

// Adapted from shaikhspeare/wanderlog-mcp PR #93 (8056607, MIT)
import { applyOp, type Json0Op } from "../ot/apply.js";
import { WanderlogError } from "../errors.js";
import { TRIP_REQUEST_TIMEOUT_MS, type RestClient } from "../transport/rest.js";
import type { ShareDBClient, ShareDBPool } from "../transport/sharedb.js";
import type { Geo, TripPlan } from "../types.js";

export type CacheEntry = {
  snapshot: TripPlan;
  version: number;
  geos: Geo[];
  client: ShareDBClient;
  remoteOpListener: (ops: Json0Op[], version: number) => void;
  closedListener: (code: number) => void;
};

type Subscription = {
  promise: Promise<CacheEntry>;
  client?: ShareDBClient;
  retire: (replacement?: Promise<CacheEntry>) => void;
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

/**
 * Live trip cache. On first access, validates the trip exists via REST
 * (fast 404 path for bad keys), then subscribes via ShareDBPool for live
 * updates. Incoming remote ops are applied to the cached doc so reads stay
 * current without refetching.
 *
 * Callers can read `entry.snapshot` and `entry.version` to prepare submit
 * ops with the correct version vector.
 */
export class TripCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly subscribing = new Map<string, Subscription>();
  private readonly liveReaders = new Map<string, Set<() => void>>();
  private readonly restFallbacks = new Map<string, Promise<TripPlan>>();

  constructor(
    private readonly rest: RestClient,
    private readonly pool: ShareDBPool,
  ) {}

  async get(tripKey: string): Promise<TripPlan> {
    const entry = await this.ensureEntry(tripKey);
    return entry.snapshot;
  }

  // Bound only the read's wait for live sync. The shared subscription and
  // writes still use the configured WebSocket timeout (30s by default).
  async read(tripKey: string, timeoutMs = 5_000): Promise<TripPlan> {
    const warm = this.entries.get(tripKey);
    if (warm?.client.isSubscribed) return warm.snapshot;

    const subscription = this.ensureEntry(tripKey);
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
    });
    let reachedDeadline = false;
    try {
      const entry = await Promise.race([subscription, deadline]);
      if (entry?.client.isSubscribed && this.entries.get(tripKey) === entry) {
        return entry.snapshot;
      }
      reachedDeadline = !entry;
    } catch (err) {
      // A shorter configured WebSocket timeout can beat the read deadline.
      if (
        !(err instanceof WanderlogError) ||
        (err.code !== "ws_timeout" && err.code !== "subscribe_timeout")
      )
        throw err;
    } finally {
      clearTimeout(timer);
    }

    return this.readWithFallback(tripKey, reachedDeadline ? subscription : undefined);
  }

  private async readWithFallback(
    tripKey: string,
    subscription?: Promise<CacheEntry>,
  ): Promise<TripPlan> {
    const readers = this.liveReaders.get(tripKey) ?? new Set<() => void>();
    this.liveReaders.set(tripKey, readers);
    const { promise, resolve, reject } = deferred<TripPlan>();
    const liveSnapshot = () => this.peekSubscribed(tripKey)?.snapshot;
    const onLive = () => {
      const snapshot = liveSnapshot();
      if (snapshot) resolve(snapshot);
    };
    readers.add(onLive);
    onLive();

    // The transport deadline belongs to the shared request. Later readers
    // can still receive a live snapshot until their own wait expires.
    const timer = setTimeout(() => {
      const snapshot = liveSnapshot();
      if (snapshot) resolve(snapshot);
      else {
        reject(
          new WanderlogError(
            "Wanderlog trip request timed out.",
            "rest_timeout",
            "Try reading the trip again in a moment.",
          ),
        );
      }
    }, TRIP_REQUEST_TIMEOUT_MS);

    void subscription?.catch((err: unknown) => {
      const code = err instanceof WanderlogError ? err.code : "unknown";
      if (code === "auth_expired" || code === "not_found") reject(err);
      console.error(`[wanderdog] Background trip subscription failed (${code})`);
    });

    if (!liveSnapshot()) {
      void this.readRestFallback(tripKey).then(
        (snapshot) => resolve(liveSnapshot() ?? snapshot),
        (err: unknown) => {
          if (err instanceof WanderlogError && err.code === "rest_timeout") onLive();
          else reject(err);
        },
      );
    }

    try {
      const snapshot = await promise;
      return liveSnapshot() ?? snapshot;
    } finally {
      clearTimeout(timer);
      readers.delete(onLive);
      if (readers.size === 0) this.liveReaders.delete(tripKey);
    }
  }

  private async readRestFallback(tripKey: string): Promise<TripPlan> {
    const pending = this.restFallbacks.get(tripKey);
    if (pending) return pending;

    const request = this.rest.getTrip(tripKey);
    this.restFallbacks.set(tripKey, request);
    try {
      return await request;
    } finally {
      // A refresh may have replaced this request while it was in flight.
      if (this.restFallbacks.get(tripKey) === request) this.restFallbacks.delete(tripKey);
    }
  }

  peekSubscribed(tripKey: string): CacheEntry | undefined {
    const entry = this.entries.get(tripKey);
    return entry?.client.isSubscribed && entry.client.version === entry.version ? entry : undefined;
  }

  async getEntry(tripKey: string): Promise<CacheEntry> {
    return this.ensureEntry(tripKey);
  }

  private async ensureEntry(tripKey: string): Promise<CacheEntry> {
    const existing = this.entries.get(tripKey);
    if (existing) {
      if (existing.client.isSubscribed) return existing;
      this.deleteEntry(tripKey);
    }

    const pending = this.subscribing.get(tripKey);
    if (pending) return pending.promise;

    // A failed subscription may have left a fallback for its existing readers.
    this.restFallbacks.delete(tripKey);
    const retired = deferred<{ replacement: Promise<CacheEntry> | undefined }>();
    const attempt: Subscription = {
      promise: Promise.race([
        retired.promise,
        Promise.resolve().then(() => this.subscribeAndCache(tripKey, attempt)),
      ]).then((result) => {
        if (!("replacement" in result)) return result;
        if (result.replacement) return result.replacement;
        throw new WanderlogError("Trip cache cleared", "ws_closed");
      }),
      retire: (replacement) => retired.resolve({ replacement }),
    };
    this.subscribing.set(tripKey, attempt);
    try {
      return await attempt.promise;
    } finally {
      if (this.subscribing.get(tripKey) === attempt) this.subscribing.delete(tripKey);
    }
  }

  private async subscribeAndCache(tripKey: string, attempt: Subscription): Promise<CacheEntry> {
    if (this.subscribing.get(tripKey) !== attempt) {
      throw new WanderlogError("Trip subscription invalidated", "ws_closed");
    }
    // REST pre-check: fails fast with 404 → WanderlogNotFoundError.
    // Without this, a bogus trip key hangs on the WS subscribe timeout.
    // The response also gives us the trip's associated geos, which the
    // WebSocket snapshot doesn't include — we store them for search biasing.
    const { geos } = await this.rest.getTripWithResources(tripKey);

    if (this.subscribing.get(tripKey) !== attempt) {
      throw new WanderlogError("Trip subscription invalidated", "ws_closed");
    }
    const client = this.pool.get(tripKey);
    attempt.client = client;
    let entry: CacheEntry | undefined;
    const pendingOps: Array<{ ops: Json0Op[]; version: number }> = [];
    const remoteOpListener = (ops: Json0Op[], version: number) => {
      if (!entry) {
        pendingOps.push({ ops, version });
        return;
      }
      if (this.entries.get(tripKey) !== entry || version <= entry.version) return;
      if (version !== entry.version + 1) {
        // The missing version may belong to our still-pending write.
        this.deleteEntry(tripKey, { waitForPendingSubmits: true });
        return;
      }
      try {
        if (ops.length > 0) entry.snapshot = applyOp(entry.snapshot, ops);
        entry.version = version;
      } catch {
        this.deleteEntry(tripKey);
      }
    };
    const closedListener = () => {
      if (this.entries.get(tripKey)?.client === client) {
        // Retiring the client suppresses background resubscription, which
        // could otherwise refresh the client without refreshing this cache.
        this.deleteEntry(tripKey);
      }
    };

    client.on("remoteOp", remoteOpListener);
    client.on("closed", closedListener);
    try {
      let snapshot = await client.subscribe();

      if (!client.isSubscribed || this.subscribing.get(tripKey) !== attempt) {
        throw new WanderlogError(
          `Trip ${tripKey} subscription closed before it could be cached`,
          "ws_closed",
        );
      }

      let version = client.snapshotVersion;
      pendingOps.sort((left, right) => left.version - right.version);
      for (const pending of pendingOps) {
        if (pending.version <= version) continue;
        if (pending.version !== version + 1) {
          throw new WanderlogError(
            `Trip ${tripKey} subscription missed an update at version ${version + 1}`,
            "version_gap",
          );
        }
        if (pending.ops.length > 0) snapshot = applyOp(snapshot, pending.ops);
        version = pending.version;
      }
      pendingOps.length = 0;

      entry = {
        snapshot,
        version,
        geos,
        client,
        remoteOpListener,
        closedListener,
      };
      this.entries.set(tripKey, entry);
      for (const onLive of this.liveReaders.get(tripKey) ?? []) onLive();
      return entry;
    } catch (err) {
      client.off("remoteOp", remoteOpListener);
      client.off("closed", closedListener);
      this.pool.evict(tripKey, client);
      throw err;
    }
  }

  /**
   * Called after submitting an op ourselves. Applies the op locally and
   * bumps the version so the cache matches what the server just accepted.
   */
  applyLocalOp(tripKey: string, ops: Json0Op[], newVersion: number): void {
    const entry = this.entries.get(tripKey);
    if (!entry) return;
    entry.snapshot = applyOp(entry.snapshot, ops);
    entry.version = newVersion;
  }

  private deleteEntry(tripKey: string, options?: { waitForPendingSubmits?: boolean }): void {
    this.restFallbacks.delete(tripKey);
    const entry = this.entries.get(tripKey);
    if (!entry) return;
    entry.client.off("remoteOp", entry.remoteOpListener);
    entry.client.off("closed", entry.closedListener);
    this.entries.delete(tripKey);
    this.pool.evict(tripKey, entry.client, options);
  }

  invalidate(tripKey: string, expectedClient?: ShareDBClient): void {
    if (expectedClient && this.entries.get(tripKey)?.client !== expectedClient) return;
    const pending = this.subscribing.get(tripKey);
    this.subscribing.delete(tripKey);
    this.deleteEntry(tripKey);
    if (pending) {
      pending.retire(this.ensureEntry(tripKey));
      if (pending.client) this.pool.evict(tripKey, pending.client);
    }
  }

  clear(): void {
    this.restFallbacks.clear();
    for (const [tripKey, pending] of this.subscribing) {
      this.subscribing.delete(tripKey);
      pending.retire();
      if (pending.client) this.pool.evict(tripKey, pending.client);
    }
    for (const tripKey of this.entries.keys()) this.deleteEntry(tripKey);
  }
}

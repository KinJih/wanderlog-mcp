// Adapted from shaikhspeare/wanderlog-mcp PR #93 (8056607, MIT)
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TripCache } from "../../src/cache/trip-cache.ts";
import { loadConfig } from "../../src/config.ts";
import type { AppContext } from "../../src/context.ts";
import { WanderlogError } from "../../src/errors.ts";
import type { Json0Op } from "../../src/ot/apply.ts";
import { getTrip } from "../../src/tools/get-trip.ts";
import { submitOp } from "../../src/tools/shared.ts";
import { RestClient } from "../../src/transport/rest.ts";
import type { ShareDBPool } from "../../src/transport/sharedb.ts";
import { buildLargeTrip } from "../fixtures/large-trip.ts";
import { queenstownTrip } from "../fixtures/queenstown-trip.ts";

class FakeShareDBClient extends EventEmitter {
  public snapshotVersion = 0;
  public isSubscribed = false;
  public subscribeCalled = 0;
  public submitCalled = 0;
  public closeCalled = 0;
  public closeDuringSubscribe = false;

  constructor(
    public version: number,
    private readonly title: string,
  ) {
    super();
  }

  async subscribe() {
    this.subscribeCalled++;
    this.snapshotVersion = this.version;
    this.isSubscribed = true;
    if (this.closeDuringSubscribe) this.isSubscribed = false;
    return {
      title: this.title,
      itinerary: { sections: [] },
    };
  }

  async submit(_ops: Json0Op[]): Promise<void> {
    if (!this.isSubscribed) throw new Error("not subscribed");
    this.submitCalled++;
    this.version++;
  }

  disconnect(code = 1000): void {
    this.isSubscribed = false;
    this.emit("closed", code);
  }

  close(): void {
    this.closeCalled++;
    this.isSubscribed = false;
  }
}

class FakeShareDBPool {
  public readonly created = new Map<string, FakeShareDBClient[]>();
  private readonly clients = new Map<string, FakeShareDBClient>();

  get(tripKey: string): FakeShareDBClient {
    let client = this.clients.get(tripKey);
    if (!client) {
      const tripClients = this.created.get(tripKey) ?? [];
      const sequence = tripClients.length + 1;
      client = new FakeShareDBClient(sequence * 10, `${tripKey} snapshot ${sequence}`);
      tripClients.push(client);
      this.created.set(tripKey, tripClients);
      this.clients.set(tripKey, client);
    }
    return client;
  }

  evict(tripKey: string, expectedClient?: FakeShareDBClient): boolean {
    const client = this.clients.get(tripKey);
    if (!client || (expectedClient && client !== expectedClient)) return false;
    this.clients.delete(tripKey);
    client.close();
    return true;
  }

  has(tripKey: string): boolean {
    return this.clients.has(tripKey);
  }
}

function makeCache() {
  let getTripCalls = 0;
  const getTrip = vi.fn(async () => ({ title: "REST snapshot" }));
  const rest = {
    getTrip,
    getTripWithResources: async () => {
      getTripCalls++;
      return { geos: [] };
    },
  } as unknown as RestClient;
  const pool = new FakeShareDBPool();
  return {
    cache: new TripCache(rest, pool as unknown as ShareDBPool),
    pool,
    getTripCalls: () => getTripCalls,
    getTrip,
  };
}

describe("TripCache subscription lifecycle", () => {
  it("waits past five seconds for a cold read and reuses the subscribed snapshot", async () => {
    vi.useFakeTimers();
    try {
      const { cache, pool } = makeCache();
      const client = pool.get("tripA");
      const subscribe = client.subscribe.bind(client);
      vi.spyOn(client, "subscribe").mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 6_000));
        return subscribe();
      });
      const settled = vi.fn();
      const cold = cache.get("tripA").then(settled, settled);
      await vi.advanceTimersByTimeAsync(5_001);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(999);
      await cold;
      const warm = await cache.get("tripA");
      expect(warm.title).toBe("tripA snapshot 1");
      expect(settled.mock.calls[0]![0]).toBe(warm);
      expect(client.subscribe).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("unregisters client listeners and evicts the client on invalidate", async () => {
    const { cache, pool } = makeCache();

    await cache.get("tripA");
    const client = pool.created.get("tripA")![0]!;
    expect(client.listenerCount("remoteOp")).toBe(1);
    expect(client.listenerCount("closed")).toBe(1);

    cache.invalidate("tripA");

    expect(client.listenerCount("remoteOp")).toBe(0);
    expect(client.listenerCount("closed")).toBe(0);
    expect(client.closeCalled).toBe(1);
    expect(pool.has("tripA")).toBe(false);
    expect((await cache.read("tripA")).title).toBe("tripA snapshot 2");
  });

  it("does not evict a replacement client when invalidating an absent entry", async () => {
    const { cache, pool } = makeCache();
    await cache.get("tripA");
    const firstClient = pool.created.get("tripA")![0]!;
    firstClient.disconnect();
    const replacementClient = pool.get("tripA");

    cache.invalidate("tripA");

    expect(pool.has("tripA")).toBe(true);
    expect(replacementClient.closeCalled).toBe(0);
  });

  it("treats repeated invalidation as a no-op", async () => {
    const { cache, pool } = makeCache();
    await cache.get("tripA");
    const client = pool.created.get("tripA")![0]!;

    cache.invalidate("tripA");
    cache.invalidate("tripA");

    expect(client.closeCalled).toBe(1);
    expect(pool.has("tripA")).toBe(false);
  });

  it("recovers from a normal close with a fresh client and snapshot", async () => {
    const { cache, pool, getTripCalls } = makeCache();
    await cache.getEntry("tripA");
    const firstClient = pool.created.get("tripA")![0]!;

    firstClient.disconnect(1000);

    expect(firstClient.listenerCount("remoteOp")).toBe(0);
    expect(firstClient.listenerCount("closed")).toBe(0);
    expect(pool.has("tripA")).toBe(false);

    const second = await cache.getEntry("tripA");
    const secondClient = pool.created.get("tripA")![1]!;
    expect(second.snapshot.title).toBe("tripA snapshot 2");
    expect(second.version).toBe(20);
    expect(secondClient).not.toBe(firstClient);
    expect(secondClient.subscribeCalled).toBe(1);
    expect(getTripCalls()).toBe(2);
  });

  it("uses the same lazy recovery path after an abnormal close", async () => {
    const { cache, pool } = makeCache();
    await cache.get("tripA");
    const firstClient = pool.created.get("tripA")![0]!;

    firstClient.disconnect(1006);

    expect(pool.has("tripA")).toBe(false);
    expect(firstClient.closeCalled).toBe(1);
    const trip = await cache.get("tripA");
    expect(trip.title).toBe("tripA snapshot 2");
  });

  it("recovers the next mutation after a close races an earlier submit", async () => {
    const { cache, pool } = makeCache();
    const ctx = {
      pool: pool as unknown as ShareDBPool,
      tripCache: cache,
    } as AppContext;
    await expect(
      submitOp(ctx, "tripA", (entry, submit) => {
        const ops: Json0Op[] = [
          {
            p: ["title"],
            od: entry.snapshot.title,
            oi: "interrupted mutation",
          },
        ];
        (entry.client as unknown as FakeShareDBClient).disconnect(1000);
        return submit(ops);
      }),
    ).rejects.toMatchObject({ code: "not_subscribed" });

    await submitOp(ctx, "tripA", (entry, submit) =>
      submit([
        {
          p: ["title"],
          od: entry.snapshot.title,
          oi: "recovered mutation",
        },
      ]),
    );

    const freshClient = pool.created.get("tripA")![1]!;
    expect(freshClient.submitCalled).toBe(1);
    expect((await cache.read("tripA")).title).toBe("recovered mutation");
  });

  it("replaces an unsubscribed entry even when no close event was observed", async () => {
    const { cache, pool } = makeCache();
    await cache.get("tripA");
    const firstClient = pool.created.get("tripA")![0]!;
    firstClient.isSubscribed = false;

    const trip = await cache.get("tripA");

    expect(trip.title).toBe("tripA snapshot 2");
    expect(firstClient.closeCalled).toBe(1);
    expect(pool.created.get("tripA")).toHaveLength(2);
  });

  it("does not publish a snapshot if the subscription closes before caching", async () => {
    const { cache, pool } = makeCache();
    const client = pool.get("tripA");
    client.closeDuringSubscribe = true;

    await expect(cache.get("tripA")).rejects.toMatchObject({ code: "ws_closed" });
    expect(client.listenerCount("remoteOp")).toBe(0);
    expect(client.listenerCount("closed")).toBe(0);
    expect(client.closeCalled).toBe(1);
    expect(pool.has("tripA")).toBe(false);
  });

  it("handles repeated subscribe and invalidate cycles without leaking listeners", async () => {
    const { cache, pool } = makeCache();

    for (let i = 0; i < 5; i++) {
      await cache.get("tripA");
      const client = pool.created.get("tripA")![i]!;
      expect(client.listenerCount("remoteOp")).toBe(1);
      expect(client.listenerCount("closed")).toBe(1);
      cache.invalidate("tripA");
      expect(client.listenerCount("remoteOp")).toBe(0);
      expect(client.listenerCount("closed")).toBe(0);
    }
  });

  it("unregisters listeners and evicts every cached client on clear", async () => {
    const { cache, pool } = makeCache();
    await cache.get("tripA");
    await cache.get("tripB");
    const clientA = pool.created.get("tripA")![0]!;
    const clientB = pool.created.get("tripB")![0]!;

    cache.clear();

    for (const client of [clientA, clientB]) {
      expect(client.listenerCount("remoteOp")).toBe(0);
      expect(client.listenerCount("closed")).toBe(0);
      expect(client.closeCalled).toBe(1);
    }
    expect(pool.has("tripA")).toBe(false);
    expect(pool.has("tripB")).toBe(false);
  });
});

describe("TripCache.read", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    { phase: "headers", subscriptionMs: 20_000, expectedMs: 15_000, result: "rest_timeout" },
    { phase: "body", subscriptionMs: 20_000, expectedMs: 15_000, result: "rest_timeout" },
    { phase: "body", subscriptionMs: 6_000, expectedMs: 6_000, result: "tripA snapshot 1" },
  ])(
    "bounds trip reads with slow REST $phase and live data at $subscriptionMs ms",
    async ({ phase, subscriptionMs, expectedMs, result }) => {
      const trip = buildLargeTrip(134, 14);
      const response = () => Response.json({ success: true, tripPlan: trip });
      const fetchMock = vi.fn<typeof fetch>().mockImplementationOnce(async () => response());
      const aborted = vi.fn();
      fetchMock.mockImplementation(async (_url, init) => {
        const delay = () =>
          new Promise<void>((resolve, reject) => {
            const signal = init?.signal;
            const abort = () => {
              clearTimeout(timer);
              aborted();
              reject(signal?.reason);
            };
            const timer = setTimeout(() => {
              signal?.removeEventListener("abort", abort);
              resolve();
            }, 12_000);
            signal?.addEventListener("abort", abort, { once: true });
          });
        if (phase === "headers") {
          await delay();
          return response();
        }
        const pending = response();
        const json = pending.json.bind(pending);
        vi.spyOn(pending, "json").mockImplementation(async () => {
          await delay();
          return json();
        });
        return pending;
      });
      vi.stubGlobal("fetch", fetchMock);

      const pool = new FakeShareDBPool();
      const client = pool.get("tripA");
      const subscribe = client.subscribe.bind(client);
      vi.spyOn(client, "subscribe").mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, subscriptionMs));
        return subscribe();
      });
      const rest = new RestClient(loadConfig({ WANDERLOG_COOKIE: "s%3Afake" }));
      const cache = new TripCache(rest, pool as unknown as ShareDBPool);
      const start = Date.now();
      const reads = Array.from({ length: 5 }, () =>
        cache.read("tripA").then(
          (snapshot) => ({ elapsed: Date.now() - start, result: snapshot.title }),
          (err: WanderlogError) => ({ elapsed: Date.now() - start, result: err.code }),
        ),
      );
      const writeEntry = cache.getEntry("tripA");
      await vi.advanceTimersByTimeAsync(20_000);

      const outcomes = await Promise.all(reads);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(client.subscribeCalled).toBe(1);
      expect((await writeEntry).snapshot.title).toBe("tripA snapshot 1");
      console.log(
        JSON.stringify({ phase, subscriptionMs, outcomes, requests: fetchMock.mock.calls.length }),
      );
      expect(outcomes).toEqual(Array.from({ length: 5 }, () => ({ elapsed: expectedMs, result })));
      expect(aborted).toHaveBeenCalledTimes(1);
    },
  );

  it("starts a fresh shared fallback after a REST timeout", async () => {
    const trip = buildLargeTrip(4, 2);
    const response = () => Response.json({ tripPlan: trip });
    const fetchMock = vi.fn<typeof fetch>(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      return response();
    });
    fetchMock
      .mockImplementationOnce(async () => response())
      .mockImplementationOnce(
        async (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const pool = new FakeShareDBPool();
    const client = pool.get("tripA");
    const subscribe = client.subscribe.bind(client);
    vi.spyOn(client, "subscribe").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20_000));
      return subscribe();
    });
    const rest = new RestClient(loadConfig({ WANDERLOG_COOKIE: "s%3Afake" }));
    const cache = new TripCache(rest, pool as unknown as ShareDBPool);
    const first = expect(cache.read("tripA", 1)).rejects.toMatchObject({ code: "rest_timeout" });
    await vi.advanceTimersByTimeAsync(10_001);
    await first;

    const retries = Promise.all([cache.read("tripA", 1), cache.read("tripA", 1)]);
    await vi.advanceTimersByTimeAsync(3);
    expect(await retries).toEqual([trip, trip]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const live = cache.getEntry("tripA");
    await vi.advanceTimersByTimeAsync(9_996);
    expect((await live).snapshot.title).toBe("tripA snapshot 1");
    expect(client.subscribeCalled).toBe(1);
  });

  it.each([401, 403, 404])(
    "preserves REST pre-check status %s while fallback is pending",
    async (status) => {
      const fetchMock = vi.fn<typeof fetch>();
      fetchMock.mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 6_000));
        return new Response(null, { status });
      });
      fetchMock.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return Response.json({ tripPlan: buildLargeTrip(4, 2) });
      });
      vi.stubGlobal("fetch", fetchMock);
      vi.spyOn(console, "error").mockImplementation(() => {});
      const rest = new RestClient(loadConfig({ WANDERLOG_COOKIE: "s%3Afake" }));
      const pool = new FakeShareDBPool();
      const cache = new TripCache(rest, pool as unknown as ShareDBPool);

      const read = expect(cache.read("tripA")).rejects.toMatchObject({
        code: status === 404 ? "not_found" : "auth_expired",
      });
      await vi.advanceTimersByTimeAsync(6_000);
      await read;
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(pool.has("tripA")).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("clears the deadline on success and reads a new snapshot after a version gap", async () => {
    const { cache, pool, getTripCalls } = makeCache();
    const first = await cache.read("tripA");
    expect(vi.getTimerCount()).toBe(0);
    const client = pool.get("tripA");
    client.emit("remoteOp", [], client.version + 2);
    expect(pool.has("tripA")).toBe(false);
    const fresh = await cache.read("tripA");
    expect(fresh).not.toBe(first);
    expect(fresh.title).toBe("tripA snapshot 2");
    expect(getTripCalls()).toBe(2);
  });

  it("joins a write's subscribe, leaves REST uncached and warms the cache in the background", async () => {
    const { cache, pool, getTrip, getTripCalls } = makeCache();
    const client = pool.get("tripA");
    const subscribe = client.subscribe.bind(client);
    vi.spyOn(client, "subscribe").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      return subscribe();
    });
    const writeEntry = cache.getEntry("tripA");
    await vi.advanceTimersByTimeAsync(0);
    const read = cache.read("tripA");
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await read).title).toBe("REST snapshot");
    const next = cache.read("tripA");
    await vi.advanceTimersByTimeAsync(1_000);
    const entry = await writeEntry;
    expect(await next).toBe(entry.snapshot);
    expect(await cache.read("tripA")).toBe(entry.snapshot);
    expect(entry.snapshot.title).toBe("tripA snapshot 1");
    expect(client.subscribe).toHaveBeenCalledTimes(1);
    expect(getTripCalls()).toBe(1);
    expect(getTrip).toHaveBeenCalledTimes(1);
  });

  it.each(["invalidate", "clear"] as const)(
    "starts fresh fallback after %s and leaves it shareable when the previous request settles",
    async (reset) => {
      const { cache, pool, getTrip: rest } = makeCache();
      const client = pool.get("tripA");
      const subscribe = client.subscribe.bind(client);
      vi.spyOn(client, "subscribe").mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return subscribe();
      });

      const previous = Promise.withResolvers<{ title: string }>();
      const fresh = Promise.withResolvers<{ title: string }>();
      rest.mockReturnValueOnce(previous.promise).mockReturnValueOnce(fresh.promise);
      const firstRead = cache.read("tripA", 10);
      await vi.advanceTimersByTimeAsync(10);
      expect(rest).toHaveBeenCalledTimes(1);

      vi.spyOn(console, "error").mockImplementation(() => {});
      cache[reset]("tripA");
      const replacement = pool.get("tripA");
      const resubscribe = replacement.subscribe.bind(replacement);
      vi.spyOn(replacement, "subscribe").mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return resubscribe();
      });
      const secondRead = cache.read("tripA", 10);
      await vi.advanceTimersByTimeAsync(10);
      expect(rest).toHaveBeenCalledTimes(2);

      previous.resolve({ title: "Previous REST snapshot" });
      expect((await firstRead).title).toBe("Previous REST snapshot");
      const thirdRead = cache.read("tripA", 10);
      await vi.advanceTimersByTimeAsync(10);
      expect(rest).toHaveBeenCalledTimes(2);

      fresh.resolve({ title: "Fresh REST snapshot" });
      expect((await secondRead).title).toBe("Fresh REST snapshot");
      expect(await thirdRead).toBe(await secondRead);
      await vi.advanceTimersByTimeAsync(80);
      expect((await cache.get("tripA")).title).toBe("tripA snapshot 2");
      expect(client.closeCalled).toBe(1);
    },
  );

  it("starts a new fallback after a live subscription disconnects", async () => {
    const { cache, pool, getTrip: rest } = makeCache();
    const client = pool.get("tripA");
    const subscribe = client.subscribe.bind(client);
    vi.spyOn(client, "subscribe").mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return subscribe();
    });
    const previous = Promise.withResolvers<{ title: string }>();
    rest.mockReturnValueOnce(previous.promise);
    const firstRead = cache.read("tripA", 10);
    await vi.advanceTimersByTimeAsync(20);
    expect((await cache.get("tripA")).title).toBe("tripA snapshot 1");

    client.disconnect();
    const replacement = pool.get("tripA");
    const resubscribe = replacement.subscribe.bind(replacement);
    vi.spyOn(replacement, "subscribe").mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return resubscribe();
    });
    const secondRead = cache.read("tripA", 10);
    await vi.advanceTimersByTimeAsync(10);
    expect(rest).toHaveBeenCalledTimes(2);
    expect((await secondRead).title).toBe("REST snapshot");

    await vi.advanceTimersByTimeAsync(10);
    previous.resolve({ title: "Previous REST snapshot" });
    expect((await firstRead).title).toBe("tripA snapshot 1");
  });

  it("starts a new fallback after a subscription fails before it is cached", async () => {
    const { cache, pool, getTrip: rest } = makeCache();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const pendingSubscription =
      Promise.withResolvers<Awaited<ReturnType<FakeShareDBClient["subscribe"]>>>();
    vi.spyOn(pool.get("tripA"), "subscribe").mockReturnValueOnce(pendingSubscription.promise);

    const previous = Promise.withResolvers<{ title: string }>();
    rest.mockReturnValueOnce(previous.promise);
    const firstRead = cache.read("tripA", 10);
    await vi.advanceTimersByTimeAsync(10);
    expect(rest).toHaveBeenCalledTimes(1);

    pendingSubscription.reject(new WanderlogError("Socket closed before subscribe", "ws_closed"));
    await vi.advanceTimersByTimeAsync(0);
    const replacement = pool.get("tripA");
    const subscribe = replacement.subscribe.bind(replacement);
    vi.spyOn(replacement, "subscribe").mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return subscribe();
    });
    const secondRead = cache.read("tripA", 10);
    await vi.advanceTimersByTimeAsync(10);
    expect(rest).toHaveBeenCalledTimes(2);
    expect((await secondRead).title).toBe("REST snapshot");

    previous.resolve({ title: "Previous REST snapshot" });
    expect((await firstRead).title).toBe("Previous REST snapshot");
    await vi.advanceTimersByTimeAsync(10);
    expect((await cache.get("tripA")).title).toBe("tripA snapshot 2");
  });

  it.each(["auth_expired", "not_found"])(
    "propagates a shared fallback %s and lets a later reader retry",
    async (code) => {
      const { cache, pool, getTrip: rest } = makeCache();
      const client = pool.get("tripA");
      const subscribe = client.subscribe.bind(client);
      vi.spyOn(client, "subscribe").mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return subscribe();
      });
      const pending = Promise.withResolvers<{ title: string }>();
      rest.mockReturnValueOnce(pending.promise);

      const reads = Promise.allSettled([cache.read("tripA", 10), cache.read("tripA", 10)]);
      await vi.advanceTimersByTimeAsync(10);
      expect(rest).toHaveBeenCalledTimes(1);
      const error = new WanderlogError("REST fallback failed", code);
      pending.reject(error);
      expect(await reads).toEqual(
        Array.from({ length: 2 }, () => ({
          status: "rejected",
          reason: error,
        })),
      );

      const retry = cache.read("tripA", 10);
      await vi.advanceTimersByTimeAsync(10);
      expect((await retry).title).toBe("REST snapshot");
      expect(rest).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(80);
    },
  );

  it("keeps a confirmed write in the live cache when the older REST fallback finishes", async () => {
    const { cache, pool, getTrip: rest } = makeCache();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const subscribing =
      Promise.withResolvers<Awaited<ReturnType<FakeShareDBClient["subscribe"]>>>();
    vi.spyOn(pool.get("tripA"), "subscribe").mockReturnValueOnce(subscribing.promise);
    const pending = Promise.withResolvers<{ title: string }>();
    rest.mockReturnValueOnce(pending.promise);
    const reads = [cache.read("tripA", 10), cache.read("tripA", 10)];
    await vi.advanceTimersByTimeAsync(10);
    expect(rest).toHaveBeenCalledExactlyOnceWith("tripA");

    subscribing.reject(new WanderlogError("Socket closed", "ws_closed"));
    await vi.advanceTimersByTimeAsync(0);
    const ctx = { tripCache: cache, pool } as unknown as AppContext;
    await submitOp(ctx, "tripA", (entry, submit) =>
      submit([{ p: ["title"], od: entry.snapshot.title, oi: "Updated" }]),
    );
    for (const read of reads) expect((await read).title).toBe("tripA snapshot 2");
    pending.resolve({ title: "Old" });
    await vi.advanceTimersByTimeAsync(0);
    expect((await cache.read("tripA")).title).toBe("Updated");
  });

  it("releases a fallback reader when a replacement subscription becomes live", async () => {
    const { cache, pool, getTrip: rest } = makeCache();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const initial = Promise.withResolvers<Awaited<ReturnType<FakeShareDBClient["subscribe"]>>>();
    vi.spyOn(pool.get("tripA"), "subscribe").mockReturnValueOnce(initial.promise);
    const fallback = Promise.withResolvers<{ title: string }>();
    rest.mockReturnValueOnce(fallback.promise);

    const result = vi.fn();
    const read = cache.read("tripA").then(result, result);
    await vi.advanceTimersByTimeAsync(5_000);
    initial.reject(new WanderlogError("Socket closed", "ws_closed"));
    await vi.advanceTimersByTimeAsync(1_000);
    const replacement = await cache.getEntry("tripA");
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toHaveBeenCalledExactlyOnceWith(replacement.snapshot);
    fallback.reject(new WanderlogError("REST expired", "rest_timeout"));
    await read;
  });

  it("gives a later reader its own deadline without restarting the shared REST request", async () => {
    const { cache, pool, getTrip: rest } = makeCache();
    const client = pool.get("tripA");
    const subscribe = client.subscribe.bind(client);
    vi.spyOn(client, "subscribe").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 16_000));
      return subscribe();
    });
    const fallback = Promise.withResolvers<{ title: string }>();
    rest.mockReturnValueOnce(fallback.promise);
    const first = expect(cache.read("tripA")).rejects.toMatchObject({ code: "rest_timeout" });
    const writeEntry = cache.getEntry("tripA");
    await vi.advanceTimersByTimeAsync(9_000);
    const laterResult = vi.fn();
    const laterRead = cache.read("tripA").then(laterResult, laterResult);
    await vi.advanceTimersByTimeAsync(6_000);
    fallback.reject(new WanderlogError("REST expired", "rest_timeout"));
    await vi.advanceTimersByTimeAsync(0);
    await first;
    expect(laterResult).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await laterRead;
    expect(laterResult).toHaveBeenCalledExactlyOnceWith((await writeEntry).snapshot);
    expect(rest).toHaveBeenCalledTimes(1);
    expect(client.subscribeCalled).toBe(1);
  });

  it("carries reads and waiting writes over to a refreshed subscription", async () => {
    const { cache, pool, getTrip: rest } = makeCache();
    const client = pool.get("tripA");
    const initial = Promise.withResolvers<Awaited<ReturnType<FakeShareDBClient["subscribe"]>>>();
    vi.spyOn(client, "subscribe").mockReturnValueOnce(initial.promise);
    const ctx = { tripCache: cache, pool } as unknown as AppContext;
    const reading = cache.read("tripA").catch((err: unknown) => err);
    const writing = submitOp(ctx, "tripA", (entry, submit) =>
      submit([{ p: ["title"], od: entry.snapshot.title, oi: "Refreshed write" }]),
    ).catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(1_000);
    cache.invalidate("tripA");
    initial.reject(new WanderlogError("Socket closed", "ws_closed"));
    const refreshed = cache.read("tripA");
    expect((await refreshed).title).toBe("tripA snapshot 2");
    expect(await reading).toMatchObject({ title: "tripA snapshot 2" });
    expect(await writing).toBeUndefined();
    expect((await cache.get("tripA")).title).toBe("Refreshed write");
    expect(client.submitCalled).toBe(0);
    expect(client.listenerCount("closed")).toBe(0);
    expect(rest).not.toHaveBeenCalled();
  });

  it("does not restart a retired subscription when clear follows refresh", async () => {
    const { cache, pool, getTripCalls } = makeCache();
    const client = pool.get("tripA");
    const initial = Promise.withResolvers<Awaited<ReturnType<FakeShareDBClient["subscribe"]>>>();
    vi.spyOn(client, "subscribe").mockReturnValueOnce(initial.promise);
    const waiting = expect(cache.getEntry("tripA")).rejects.toMatchObject({ code: "ws_closed" });
    await vi.advanceTimersByTimeAsync(0);

    cache.invalidate("tripA");
    cache.clear();
    initial.reject(new WanderlogError("Socket closed", "ws_closed"));
    await waiting;
    expect(getTripCalls()).toBe(1);
    expect(pool.has("tripA")).toBe(false);
  });

  it("filters the Queenstown REST fallback by day and includes the hotel index", async () => {
    const { cache, pool, getTrip: rest } = makeCache();
    const trip = structuredClone(queenstownTrip);
    const sections = trip.itinerary.sections;
    const hotel = sections.find((s) => s.type === "hotels")!.blocks.pop()!;
    sections.find((s) => s.date === "2026-05-04")!.blocks.push(hotel);
    rest.mockResolvedValueOnce(trip);
    vi.spyOn(pool.get("tripA"), "subscribe").mockRejectedValueOnce(
      new WanderlogError("timeout", "ws_timeout"),
    );
    const result = await getTrip({ tripCache: cache } as AppContext, {
      trip_key: "tripA",
      day: "day 2",
    });
    const text = result.content[0]!.text;
    expect(text).toContain("May 4");
    expect(text).not.toContain("May 3");
    expect(text).toContain("[hotel #1] Rendezvous Heritage Hotel Queenstown");
  });

  it("handles and logs a late failure after returning REST data", async () => {
    const { cache, pool } = makeCache();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(pool.get("tripA"), "subscribe").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new WanderlogError("closed", "ws_closed");
    });
    const read = cache.read("tripA", 10);
    await vi.advanceTimersByTimeAsync(10);
    expect((await read).title).toBe("REST snapshot");
    await vi.advanceTimersByTimeAsync(10);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/^\[wanderdog\].*ws_closed/));
  });

  it.each(["ws_timeout", "subscribe_timeout"])("uses REST on early %s", async (code) => {
    const { cache, pool, getTrip } = makeCache();
    vi.spyOn(pool.get("tripA"), "subscribe").mockRejectedValue(new WanderlogError("timeout", code));
    expect((await cache.read("tripA")).title).toBe("REST snapshot");
    expect(getTrip).toHaveBeenCalledWith("tripA");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["auth_expired", "not_found", "validation", "ws_closed", "version_gap"])(
    "propagates %s unchanged",
    async (code) => {
      const { cache, pool, getTrip } = makeCache();
      const error = new WanderlogError("failed", code);
      vi.spyOn(pool.get("tripA"), "subscribe").mockRejectedValue(error);
      await expect(cache.read("tripA")).rejects.toBe(error);
      expect(getTrip).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

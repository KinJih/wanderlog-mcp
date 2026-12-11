import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ws from "ws";
import { TripCache } from "../../src/cache/trip-cache.ts";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import { addHotel } from "../../src/tools/add-hotel.ts";
import { annotatePlace } from "../../src/tools/annotate-place.ts";
import { moveBlock } from "../../src/tools/move-block.ts";
import { movePlace } from "../../src/tools/move-place.ts";
import { reorderPlaces } from "../../src/tools/reorder-places.ts";
import { submitOp } from "../../src/tools/shared.ts";
import { ShareDBClient, ShareDBPool, WS_TIMEOUT_MS } from "../../src/transport/sharedb.ts";
import { isPlaceBlock } from "../../src/types.ts";
import { queenstownTrip } from "../fixtures/queenstown-trip.ts";

vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");

  class FakeWebSocket extends EventEmitter {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 3;
    static instances: FakeWebSocket[] = [];

    readyState = FakeWebSocket.CONNECTING;
    readonly sent: Array<Record<string, unknown>> = [];

    constructor() {
      super();
      FakeWebSocket.instances.push(this);
    }

    send(data: string): void {
      if (this.readyState !== FakeWebSocket.OPEN) throw new Error("WebSocket is not open");
      this.sent.push(JSON.parse(data));
    }

    close(): void {
      this.terminate();
    }

    terminate(): void {
      if (this.readyState === FakeWebSocket.CLOSED) return;
      this.readyState = FakeWebSocket.CLOSED;
      this.emit("close", 1006);
    }

    open(): void {
      this.readyState = FakeWebSocket.OPEN;
      this.emit("open");
    }

    receive(frame: unknown): void {
      this.emit("message", Buffer.from(JSON.stringify(frame)));
    }

    sentActions(): unknown[] {
      return this.sent.map((f) => f.a);
    }
  }

  return { default: FakeWebSocket };
});

type FakeSocket = {
  readyState: number;
  sent: Array<Record<string, unknown>>;
  emit(event: string, ...args: unknown[]): boolean;
  open(): void;
  receive(frame: unknown): void;
  terminate(): void;
  sentActions(): unknown[];
};
const FakeWebSocket = ws as unknown as { instances: FakeSocket[] };

const config = { wsBaseUrl: "wss://test", baseUrl: "https://test", userAgent: "test" } as any;
const INIT = { a: "init", id: "sess", protocol: 1, protocolMinor: 2, type: "json0" };
const HS = { a: "hs", id: "sess", protocol: 1, protocolMinor: 2, type: "json0" };
const SUBSCRIBE_ACK = { a: "s", c: "TripPlans", d: "tripA", data: { v: 7, data: { title: "t" } } };

const flush = () => vi.advanceTimersByTimeAsync(0);
const latestSocket = () => FakeWebSocket.instances.at(-1)!;

function completeHandshake(socket: FakeSocket): void {
  socket.open();
  socket.receive(INIT);
  socket.receive(HS);
}

async function subscribedClient(wsTimeoutMs?: number) {
  const client = new ShareDBClient({ ...config, wsTimeoutMs }, "tripA");
  const subscribed = client.subscribe();
  completeHandshake(latestSocket());
  await flush();
  latestSocket().receive(SUBSCRIBE_ACK);
  await subscribed;
  return client;
}

describe("ShareDBClient connection lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("sends the handshake only after the server's init frame", async () => {
    const client = new ShareDBClient(config, "tripA");
    const connected = client.connect();
    const socket = latestSocket();

    socket.open();
    expect(socket.sent).toEqual([]);

    socket.receive(INIT);
    expect(socket.sentActions()).toEqual(["hs"]);

    socket.receive(HS);
    await expect(connected).resolves.toBeUndefined();
    client.close();
  });

  it("rejects instead of hanging when the socket closes before the handshake", async () => {
    const client = new ShareDBClient(config, "tripA");
    const connected = client.connect();
    latestSocket().terminate();

    await expect(connected).rejects.toMatchObject({ code: "ws_closed" });
    expect((client as any).reconnectTimer).toBeUndefined();
    client.close();
  });

  it("can retry after a pre-handshake close", async () => {
    const client = new ShareDBClient(config, "tripA");
    const first = client.connect();
    const firstSocket = latestSocket();
    firstSocket.terminate();
    await expect(first).rejects.toMatchObject({ code: "ws_closed" });

    const second = client.connect();
    expect(latestSocket()).not.toBe(firstSocket);
    completeHandshake(latestSocket());
    await expect(second).resolves.toBeUndefined();
    client.close();
  });

  it.each([
    [
      { code: 4001, message: "Too many requests" },
      { code: "rate_limited", message: "Wanderlog rejected the request (4001): Too many requests" },
    ],
    [
      { a: "hs", error: { message: "Handshake rejected" } },
      { code: "ws_error", message: "Handshake rejected" },
    ],
  ])("surfaces a rejection frame sent in place of the handshake ack", async (frame, error) => {
    const client = new ShareDBClient(config, "tripA");
    const connected = client.connect();
    const socket = latestSocket();
    socket.open();
    socket.receive(INIT);
    expect(socket.sentActions()).toEqual(["hs"]);
    socket.receive(frame);

    await expect(connected).rejects.toMatchObject(error);
    expect((client as any).reconnectTimer).toBeUndefined();
    client.close();
  });

  it("schedules reconnect when an established socket drops", async () => {
    const client = new ShareDBClient(config, "tripA");
    const connected = client.connect();
    completeHandshake(latestSocket());
    await connected;

    const closed = vi.fn();
    client.on("closed", closed);
    latestSocket().terminate();
    expect(closed).toHaveBeenCalledWith(1006);
    expect((client as any).reconnectTimer).toBeDefined();
    client.close();
  });

  it.each([
    [undefined, 30_000],
    [25, 25],
  ] as const)(
    "times out the handshake at the configured deadline (%s)",
    async (wsTimeoutMs, deadline) => {
      const client = new ShareDBClient({ ...config, wsTimeoutMs }, "tripA");
      const result = client.connect().catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(deadline - 1);
      expect(latestSocket().readyState).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toMatchObject({ code: "ws_timeout" });
      client.close();
    },
  );

  it.each(["subscribe", "submit"] as const)(
    "waits exactly the configured time for the %s acknowledgement",
    async (stage) => {
      const deadline = 45_123;
      const client =
        stage === "submit"
          ? await subscribedClient(deadline)
          : new ShareDBClient({ ...config, wsTimeoutMs: deadline }, "tripA");
      const pending =
        stage === "subscribe"
          ? client.subscribe()
          : client.submit([{ p: ["title"], oi: "Updated" }]);
      const onResolve = vi.fn();
      const onReject = vi.fn();
      void pending.then(onResolve, onReject);
      if (stage === "subscribe") completeHandshake(latestSocket());
      await flush();
      expect(latestSocket().sentActions().at(-1)).toBe(stage === "subscribe" ? "s" : "op");
      await vi.advanceTimersByTimeAsync(deadline - 1);
      expect(onResolve).not.toHaveBeenCalled();
      expect(onReject).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onReject).toHaveBeenCalledWith(expect.objectContaining({ code: `${stage}_timeout` }));
      client.close();
    },
  );

  it("ignores late events from a socket that has been replaced", async () => {
    const client = new ShareDBClient(config, "tripA");
    const first = client.connect();
    const staleSocket = latestSocket();
    const firstFailed = expect(first).rejects.toMatchObject({ code: "ws_timeout" });
    await vi.advanceTimersByTimeAsync(WS_TIMEOUT_MS);
    await firstFailed;

    const subscribed = client.subscribe();
    const current = latestSocket();
    expect(current).not.toBe(staleSocket);
    completeHandshake(current);
    await flush();
    current.receive(SUBSCRIBE_ACK);
    await subscribed;

    const timerBefore = (client as any).reconnectTimer;
    expect(() => {
      staleSocket.emit("open");
      staleSocket.emit("message", Buffer.from(JSON.stringify(INIT)));
      staleSocket.emit("close", 1006);
    }).not.toThrow();
    expect(client.isSubscribed).toBe(true);
    expect((client as any).reconnectTimer).toBe(timerBefore);

    // The reconnect scheduled by the timed-out attempt finds the live socket.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(client.isSubscribed).toBe(true);
    client.close();
  });

  it("shares one socket between the reconnect timer and an in-flight connect()", async () => {
    const client = await subscribedClient();
    latestSocket().terminate();
    expect((client as any).reconnectTimer).toBeDefined();

    const toolConnect = client.connect();
    expect(FakeWebSocket.instances).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeWebSocket.instances).toHaveLength(2);

    completeHandshake(latestSocket());
    await toolConnect;
    await flush();
    latestSocket().receive(SUBSCRIBE_ACK);
    await flush();
    expect(client.isSubscribed).toBe(true);
    client.close();
  });

  it("does not leak a rejection when resubscribing after a reconnect fails", async () => {
    const client = await subscribedClient();
    latestSocket().terminate();

    await vi.advanceTimersByTimeAsync(1_000);
    const reconnected = latestSocket();
    completeHandshake(reconnected);
    await flush();
    expect(reconnected.sentActions()).toEqual(["hs", "s"]);

    reconnected.receive({ error: { message: "boom" } });
    await flush();

    expect(client.isSubscribed).toBe(false);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect((client as any).reconnectTimer).toBeUndefined();
    client.close();
  });

  it("deduplicates concurrent subscribe() calls into one request", async () => {
    const client = new ShareDBClient(config, "tripA");
    const a = client.subscribe();
    const b = client.subscribe();
    const socket = latestSocket();
    completeHandshake(socket);
    await flush();

    expect(socket.sentActions().filter((x) => x === "s")).toHaveLength(1);
    socket.receive(SUBSCRIBE_ACK);
    await expect(Promise.all([a, b])).resolves.toEqual([{ title: "t" }, { title: "t" }]);
    client.close();
  });
});

describe("hotel writes through the live trip cache", () => {
  const hotelsPath = ["itinerary", "sections", 1, "blocks"];
  const args = {
    trip_key: "tripA",
    hotel: "Beta",
    check_in: "2026-05-03",
    check_out: "2026-05-04",
  };
  const opFrame = { a: "op", c: "TripPlans", d: "tripA" };
  let pool: ShareDBPool;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    pool = new ShareDBPool({ ...config, cookieHeader: "connect.sid=test" });
  });

  afterEach(() => {
    pool.closeAll();
    vi.useRealTimers();
  });

  it.each([
    ["prepend before ack", 2, 2],
    ["prepend delivered after transformed ack", 2, 2],
    ["rename before ack", 1, 2],
    ["subscription closes after ack", 1, 2],
    ["prepend committed after ack", 2, 1],
    ["no concurrent change", 1, 1],
  ] as const)("%s", async (scenario, betaIndex, subscriptions) => {
    let server = structuredClone(queenstownTrip);
    let version = 7;
    const alpha = server.itinerary.sections[1]!.blocks.filter(isPlaceBlock)[0]!;
    alpha.place.name = "Alpha";
    const rest = {
      getTripWithResources: vi.fn(async () => ({ geos: [] })),
      searchPlacesAutocomplete: async () => [{ place_id: "beta" }],
      getPlaceDetails: async () => ({ ...alpha.place, name: "Beta", place_id: "beta" }),
      getPlacePhotos: async () => [],
    };
    const tripCache = new TripCache(rest as unknown as AppContext["rest"], pool);
    const replay = vi.spyOn(tripCache, "applyLocalOp");
    const ctx = { pool, tripCache, rest, userId: 1 } as unknown as AppContext;

    async function subscribe(socket: FakeSocket) {
      completeHandshake(socket);
      await flush();
      expect(socket.sentActions().at(-1)).toBe("s");
      socket.receive({ ...SUBSCRIBE_ACK, data: { v: version, data: server } });
      await flush();
    }

    function commit(ops: Json0Op[]) {
      server = applyOp(server, ops);
      return { ...opFrame, v: version++, op: ops };
    }

    const warm = tripCache.getEntry("tripA");
    await flush();
    const socket = latestSocket();
    await subscribe(socket);
    const entry = await warm;
    const remoteOp = vi.fn();
    entry.client.on("remoteOp", remoteOp);

    const adding = addHotel(ctx, args);
    await flush();
    const insert = socket.sent.at(-1)!;
    expect(insert).toMatchObject({ a: "op", v: 7, op: [{ p: [...hotelsPath, 1] }] });
    const prepend = [
      {
        p: [...hotelsPath, 0],
        li: { ...alpha, id: 42, place: { ...alpha.place, name: "Collaborator Hotel" } },
      },
    ];
    const earlierRemote =
      scenario === "rename before ack"
        ? commit([{ p: ["title"], oi: "Renamed trip" }])
        : scenario === "prepend before ack" ||
            scenario === "prepend delivered after transformed ack"
          ? commit(prepend)
          : undefined;
    const delayed = scenario === "prepend delivered after transformed ack";
    if (earlierRemote && !delayed) {
      socket.receive({ ...earlierRemote, src: "collaborator", seq: insert.seq });
      expect(entry.version).toBe(8);
    }

    const inserted = (insert.op as Json0Op[])[0]!;
    const transformedIndex = earlierRemote && scenario !== "rename before ack" ? 2 : 1;
    socket.receive({
      ...commit([{ ...inserted, p: [...hotelsPath, transformedIndex] }]),
      src: "sess",
      seq: insert.seq,
    });
    expect(remoteOp).toHaveBeenCalledTimes(earlierRemote && !delayed ? 1 : 0);
    if (scenario === "subscription closes after ack") socket.terminate();
    await flush();
    if (delayed) {
      expect(entry.version).toBe(7);
      expect(replay).not.toHaveBeenCalled();
      expect(latestSocket()).not.toBe(socket);
      socket.receive({ ...earlierRemote, src: "collaborator", seq: insert.seq });
    }

    const read = tripCache.getEntry("tripA");
    await flush();
    if (latestSocket() !== socket) await subscribe(latestSocket());
    expect((await adding).isError).toBeUndefined();
    const updated = await read;
    if (scenario === "prepend committed after ack") {
      expect(updated.version).toBe(8);
      socket.receive({ ...commit(prepend), src: "collaborator" });
    }
    const versionAfterAdd = updated.version;
    const replayCountAfterAdd = replay.mock.calls.length;
    const names = updated.snapshot.itinerary.sections[1]!.blocks.filter(isPlaceBlock).map(
      (block) => block.place.name,
    );

    const editing = annotatePlace(ctx, { trip_key: "tripA", place: "Beta", start_time: "09:00" });
    await flush();
    const editSocket = latestSocket();
    const edit = editSocket.sent.at(-1)!;
    expect(edit.a).toBe("op");
    const editOp = (edit.op as Json0Op[])[0]!;
    const blocks = server.itinerary.sections[1]!.blocks;
    const target = blocks[Number(editOp.p.at(-2))];
    const targetName = target && isPlaceBlock(target) ? target.place.name : undefined;
    // A stale version may make the server reject the edit. Only apply edits
    // which claim to be based on the current server version.
    if (edit.v === version) {
      editSocket.receive({ ...commit([editOp]), src: "sess", seq: edit.seq });
    } else {
      editSocket.receive({ a: "op", seq: edit.seq, error: "Version mismatch" });
    }
    const editResult = await editing;
    expect({
      names,
      betaPath: editOp.p,
      serverTarget: targetName,
      error: editResult.isError,
      versionAfterAdd,
      replayCountAfterAdd,
      cacheVersion: updated.version,
      subscriptions: rest.getTripWithResources.mock.calls.length,
    }).toEqual({
      names: betaIndex === 2 ? ["Collaborator Hotel", "Alpha", "Beta"] : ["Alpha", "Beta"],
      betaPath: [...hotelsPath, betaIndex, "startTime"],
      serverTarget: "Beta",
      error: undefined,
      versionAfterAdd:
        scenario === "no concurrent change" || scenario === "subscription closes after ack" ? 8 : 9,
      replayCountAfterAdd: subscriptions === 1 ? 1 : 0,
      cacheVersion: version,
      subscriptions,
    });
    if (subscriptions === 1) expect(updated).toBe(entry);
  });
});

describe("cache updates across subscriptions", () => {
  const remoteFrame = { a: "op", c: "TripPlans", d: "tripA", src: "collaborator" };
  let pool: ShareDBPool;
  let tripCache: TripCache;
  let ctx: AppContext;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    pool = new ShareDBPool(config);
    const rest = { getTripWithResources: vi.fn(async () => ({ geos: [] })) };
    tripCache = new TripCache(rest as unknown as AppContext["rest"], pool);
    ctx = { pool, tripCache, rest } as unknown as AppContext;
  });

  afterEach(() => {
    pool.closeAll();
    vi.useRealTimers();
  });

  async function openSubscription() {
    await flush();
    const socket = latestSocket();
    completeHandshake(socket);
    await flush();
    expect(socket.sentActions()).toEqual(["hs", "s"]);
    return socket;
  }

  it("applies immediate remote ops in order and skips ops already in the subscribe snapshot", async () => {
    const read = tripCache.getEntry("tripA");
    const socket = await openSubscription();
    socket.receive({ ...remoteFrame, v: 6, op: [{ p: ["title", 1], si: "0" }] });
    socket.receive({ ...SUBSCRIBE_ACK, data: { v: 7, data: { title: "t0" } } });
    socket.receive({ ...remoteFrame, v: 7, op: [{ p: ["title", 2], si: "1" }] });
    socket.receive({ ...remoteFrame, v: 8, op: [{ p: ["title", 3], si: "2" }] });

    const entry = await read;
    expect(entry.snapshot.title).toBe("t012");
    expect(entry.version).toBe(9);
    expect(entry.client.version).toBe(9);

    socket.receive({ ...remoteFrame, v: 9, op: [{ p: ["title", 4], si: "3" }] });
    expect((await tripCache.get("tripA")).title).toBe("t0123");
  });

  it("refreshes concurrent reads and preserves a pending write when a later remote op arrives first", async () => {
    const warm = tripCache.getEntry("tripA");
    const socket = await openSubscription();
    const snapshot = structuredClone(queenstownTrip);
    socket.receive({ ...SUBSCRIBE_ACK, data: { v: 7, data: snapshot } });
    const entry = await warm;
    const replay = vi.spyOn(tripCache, "applyLocalOp");
    const blocks = snapshot.itinerary.sections[1]!.blocks;
    const ops: Json0Op[] = [
      { p: ["itinerary", "sections", 1, "blocks", blocks.length], li: { ...blocks[0], id: 42 } },
    ];
    const writing = submitOp(ctx, "tripA", async (lockedEntry, submit) => {
      await submit(ops);
      return lockedEntry.snapshot;
    });
    void writing.catch(() => {});
    await flush();
    const write = socket.sent.at(-1)!;
    expect(write).toMatchObject({ a: "op", v: 7, op: ops });

    const remoteOps = [{ p: ["title"], oi: "Collaborator title" }];
    const updated = applyOp(applyOp(snapshot, ops), remoteOps);
    socket.receive({ ...remoteFrame, v: 8, op: remoteOps });
    expect(entry.client.isSubscribed).toBe(true);

    const read = tripCache.getEntry("tripA");
    const replacement = await openSubscription();
    expect(replacement).not.toBe(socket);
    replacement.receive({ ...SUBSCRIBE_ACK, data: { v: 9, data: updated } });
    const refreshed = await read;
    expect(refreshed.snapshot).toEqual(updated);
    expect(refreshed.version).toBe(9);

    socket.receive({ ...remoteFrame, src: "sess", seq: write.seq, v: 7 });
    expect(await writing).toEqual(updated);
    expect(entry.client.version).toBe(9);
    expect(entry.client.isSubscribed).toBe(false);
    expect(replay).not.toHaveBeenCalled();
    expect(await tripCache.getEntry("tripA")).toBe(refreshed);
  });

  it("tracks empty remote ops before and after the subscribe ack", async () => {
    const read = tripCache.getEntry("tripA");
    const socket = await openSubscription();
    socket.receive({ ...remoteFrame, v: 7, op: [] });
    socket.receive(SUBSCRIBE_ACK);
    const entry = await read;
    expect(entry.snapshot.title).toBe("t");
    expect(entry.version).toBe(8);
    expect(entry.client.version).toBe(8);

    socket.receive({ ...remoteFrame, v: 8, op: [] });
    socket.receive({ ...remoteFrame, v: 9, op: [{ p: ["title", 1], si: "1" }] });
    expect(entry.version).toBe(10);
    expect(entry.client.version).toBe(10);
    expect(entry.snapshot.title).toBe("t1");
    expect(await tripCache.getEntry("tripA")).toBe(entry);
  });

  it.each(["buffered", "live"] as const)(
    "refetches on the next access after a gap in %s remote ops",
    async (delivery) => {
      const read = tripCache.getEntry("tripA");
      const socket = await openSubscription();
      const client = pool.get("tripA");
      const firstOp = { ...remoteFrame, v: 7, op: [{ p: ["title", 1], si: "1" }] };
      const secondOp = { ...remoteFrame, v: 8, op: [{ p: ["title", 1], si: "2" }] };

      if (delivery === "buffered") {
        const rejected = expect(read).rejects.toMatchObject({ code: "version_gap" });
        socket.receive(secondOp);
        socket.receive(SUBSCRIBE_ACK);
        await rejected;
      } else {
        socket.receive(SUBSCRIBE_ACK);
        const entry = await read;
        socket.receive(secondOp);
        expect(entry.snapshot.title).toBe("t");
        expect(entry.version).toBe(7);
      }

      socket.receive(firstOp);
      expect(client.isSubscribed).toBe(false);
      expect(pool.has("tripA")).toBe(false);
      expect(client.listenerCount("remoteOp")).toBe(0);
      expect(client.listenerCount("closed")).toBe(0);

      const refreshed = tripCache.getEntry("tripA");
      const replacement = await openSubscription();
      expect(replacement).not.toBe(socket);
      replacement.receive({ ...SUBSCRIBE_ACK, data: { v: 9, data: { title: "t21" } } });
      const entry = await refreshed;
      expect(entry.client).not.toBe(client);
      expect(entry.snapshot.title).toBe("t21");
      expect(entry.version).toBe(9);
      expect(entry.client.version).toBe(9);

      replacement.receive(secondOp);
      expect(await tripCache.getEntry("tripA")).toBe(entry);
      expect(entry.snapshot.title).toBe("t21");
    },
  );

  it.each([
    {
      name: "one op ahead of the snapshot",
      beforeAck: [[7, 1, "1"]],
      snapshot: { v: 7, data: { title: "t" } },
      title: "t1",
      version: 8,
    },
    {
      name: "ops received out of version order around the ack",
      beforeAck: [[8, 2, "2"]],
      snapshot: { v: 7, data: { title: "t" } },
      afterAck: [7, 1, "1"],
      title: "t12",
      version: 9,
    },
    {
      name: "out-of-order ops with one already included in the snapshot",
      beforeAck: [
        [9, 3, "3"],
        [7, 1, "1"],
        [8, 2, "2"],
      ],
      snapshot: { v: 8, data: { title: "t1" } },
      title: "t123",
      version: 10,
    },
    {
      name: "a snapshot newer than all buffered ops",
      beforeAck: [[7, 1, "1"]],
      snapshot: { v: 9, data: { title: "t12" } },
      title: "t12",
      version: 9,
    },
  ] satisfies Array<{
    name: string;
    beforeAck: Array<[number, number, string]>;
    snapshot: { v: number; data: { title: string } };
    afterAck?: [number, number, string];
    title: string;
    version: number;
  }>)("uses the reconciled version for the first write with $name", async (scenario) => {
    const mutation = submitOp(ctx, "tripA", async (entry, submit) => {
      const title = entry.snapshot.title;
      expect(title).toBe(scenario.title);
      expect(entry.version).toBe(scenario.version);
      expect(entry.client.version).toBe(entry.version);
      await submit([{ p: ["title", title.length], si: "!" }]);
      return entry.snapshot.title;
    });
    const assertion = expect(mutation).resolves.toBe(`${scenario.title}!`);
    const socket = await openSubscription();
    function receiveRemote([v, index, si]: [number, number, string]) {
      socket.receive({ ...remoteFrame, v, op: [{ p: ["title", index], si }] });
    }
    scenario.beforeAck.forEach(receiveRemote);
    socket.receive({ ...SUBSCRIBE_ACK, data: scenario.snapshot });
    if (scenario.afterAck) receiveRemote(scenario.afterAck);

    await flush();
    const write = socket.sent.at(-1)!;
    expect(write).toMatchObject({
      a: "op",
      v: scenario.version,
      op: [{ p: ["title", scenario.title.length], si: "!" }],
    });
    socket.receive({ ...remoteFrame, src: "sess", seq: write.seq, v: scenario.version });
    await assertion;
  });

  it.each(["reorder places", "move place", "relative block position"] as const)(
    "verifies a saved move by ID after a refetch for %s",
    async (destination) => {
      const trip = structuredClone(queenstownTrip);
      const section = trip.itinerary.sections[2]!;
      const gardens = section.blocks[0]!;
      const museum = { id: 1, type: "place" as const, place: { name: "Museum" } };
      section.blocks.push(museum);

      const mutation =
        destination === "reorder places"
          ? reorderPlaces(ctx, {
              trip_key: "tripA",
              section: section.heading,
              place_ref: "Queenstown Gardens",
              position: 2,
            })
          : destination === "move place"
            ? movePlace(ctx, {
                trip_key: "tripA",
                target_section: section.heading,
                place_ref: "Queenstown Gardens",
                position: 2,
              })
            : moveBlock(ctx, {
                trip_key: "tripA",
                block: "Queenstown Gardens",
                after: "Museum",
              });
      const socket = await openSubscription();
      socket.receive({ ...SUBSCRIBE_ACK, data: { v: 7, data: trip } });
      await flush();
      const write = socket.sent.at(-1)!;
      const move = { p: ["itinerary", "sections", 2, "blocks", 0], lm: 1 };
      expect(write).toMatchObject({ a: "op", v: 7, op: [move] });

      const withMove = applyOp(trip, [move]);
      if (destination === "reorder places") {
        withMove.itinerary.sections.unshift({ ...section, id: 2, heading: "New list", blocks: [] });
      } else {
        withMove.itinerary.sections[2]!.blocks.unshift({
          id: 2,
          type: "note",
          text: { ops: [{ insert: "New note" }] },
        });
        if (destination === "move place") {
          withMove.itinerary.sections[2]!.blocks.unshift({
            id: 3,
            type: "place",
            place: { name: "Collaborator place" },
          });
        }
      }
      socket.receive({ ...remoteFrame, src: "sess", seq: write.seq, v: 8 });
      const replacement = await openSubscription();
      replacement.receive({ ...SUBSCRIBE_ACK, data: { v: 9, data: withMove } });

      const result = await mutation;
      expect(result.isError).toBeUndefined();
      const position = destination === "reorder places" ? 2 : 3;
      expect(result.content[0]!.text).toContain(`position ${position}`);
      const refreshed = await tripCache.get("tripA");
      const movedSection = refreshed.itinerary.sections.find(
        (current) => current.id === section.id,
      );
      const blocks = movedSection!.blocks;
      expect(
        (destination === "move place" ? blocks.filter(isPlaceBlock) : blocks)[position - 1],
      ).toEqual(gardens);
    },
  );

  it("reads the live replacement entry when preparing a second batch", async () => {
    const read = tripCache.getEntry("tripA");
    const firstSocket = await openSubscription();
    firstSocket.receive(SUBSCRIBE_ACK);
    const original = await read;
    const betweenBatches = Promise.withResolvers<void>();

    const mutation = submitOp(ctx, "tripA", async (entry, submit) => {
      await submit([{ p: ["title"], oi: "First batch" }]);
      await betweenBatches.promise;
      const { snapshot, version, client, geos } = entry;
      expect(snapshot.title).toBe("Collaborator edit");
      expect(version).toBe(10);
      expect(client).not.toBe(original.client);
      expect(client).toBe(pool.get("tripA"));
      expect(geos).not.toBe(original.geos);
      await submit([{ p: ["title", snapshot.title.length], si: " then second batch" }]);
      return entry.snapshot.title;
    });
    const assertion = expect(mutation).resolves.toBe("Collaborator edit then second batch");
    await flush();
    firstSocket.receive({ ...remoteFrame, src: "sess", seq: firstSocket.sent.at(-1)!.seq, v: 8 });
    const secondSocket = await openSubscription();
    secondSocket.receive({ ...SUBSCRIBE_ACK, data: { v: 9, data: { title: "First batch" } } });
    await flush();
    secondSocket.receive({ ...remoteFrame, v: 9, op: [{ p: ["title"], oi: "Collaborator edit" }] });
    betweenBatches.resolve();
    await flush();
    const secondBatch = secondSocket.sent.at(-1)!;
    expect(secondBatch).toMatchObject({ a: "op", v: 10 });
    secondSocket.receive({ ...remoteFrame, src: "sess", seq: secondBatch.seq, v: 10 });
    await assertion;
  });

  it("reports a saved write and evicts the failed replacement subscription", async () => {
    const mutation = submitOp(ctx, "tripA", (_entry, submit) =>
      submit([{ p: ["title"], oi: "Saved title" }]),
    );
    const assertion = expect(mutation).rejects.toMatchObject({
      code: "write_saved_unverified",
      message: expect.stringContaining("saved the write"),
      hint: expect.stringContaining("wanderlog_get_trip before retrying"),
    });
    const firstSocket = await openSubscription();
    firstSocket.receive(SUBSCRIBE_ACK);
    await flush();
    firstSocket.receive({ ...remoteFrame, src: "sess", seq: firstSocket.sent.at(-1)!.seq, v: 8 });
    const replacement = await openSubscription();
    replacement.receive({ error: "Refetch failed" });
    await assertion;

    expect(pool.has("tripA")).toBe(false);
    const read = tripCache.getEntry("tripA");
    const freshSocket = await openSubscription();
    freshSocket.receive({ ...SUBSCRIBE_ACK, data: { v: 9, data: { title: "Saved title" } } });
    expect((await read).snapshot.title).toBe("Saved title");
    expect(firstSocket.sentActions()).toEqual(["hs", "s", "op"]);
  });
});

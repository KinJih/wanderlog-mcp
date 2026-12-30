import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ws from "ws";
import { TripCache } from "../../src/cache/trip-cache.ts";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import { addHotel } from "../../src/tools/add-hotel.ts";
import { addNote } from "../../src/tools/add-note.ts";
import { annotatePlace } from "../../src/tools/annotate-place.ts";
import { getTrip } from "../../src/tools/get-trip.ts";
import { moveBlock } from "../../src/tools/move-block.ts";
import { movePlace } from "../../src/tools/move-place.ts";
import { reorderPlaces } from "../../src/tools/reorder-places.ts";
import { submitOp } from "../../src/tools/shared.ts";
import { ShareDBClient, ShareDBPool, WS_TIMEOUT_MS } from "../../src/transport/sharedb.ts";
import { isPlaceBlock } from "../../src/types.ts";
import { buildLargeTrip } from "../fixtures/large-trip.ts";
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

  it("rejects a pre-handshake close and allows an explicit retry", async () => {
    const client = new ShareDBClient(config, "tripA");
    const first = client.connect();
    const firstSocket = latestSocket();
    firstSocket.terminate();
    await expect(first).rejects.toMatchObject({ code: "ws_closed" });
    expect(vi.getTimerCount()).toBe(0);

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
      { code: "ws_error", message: "Wanderlog returned a WebSocket error." },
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
    expect(vi.getTimerCount()).toBe(0);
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
    expect(vi.getTimerCount()).toBe(1);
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

describe("writes and remote ops through the live trip cache", () => {
  const remoteFrame = { a: "op", c: "TripPlans", d: "tripA", src: "collaborator" };
  const insertTitle = (index: number, si: string): Json0Op => ({ p: ["title", index], si });
  const setTitle = (oi: string): Json0Op => ({ p: ["title"], oi });
  const alpha = queenstownTrip.itinerary.sections[1]!.blocks.filter(isPlaceBlock)[0]!;
  let ctx: AppContext;
  let pool: ShareDBPool;
  let tripCache: TripCache;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    pool = new ShareDBPool({ ...config, cookieHeader: "connect.sid=test" });
    const rest = {
      getTripWithResources: vi.fn(async () => ({ geos: [] })),
      searchPlacesAutocomplete: async () => [{ place_id: "beta" }],
      getPlaceDetails: async () => ({ ...alpha.place, name: "Beta", place_id: "beta" }),
      getPlacePhotos: async () => [],
    } as unknown as AppContext["rest"];
    tripCache = new TripCache(rest, pool);
    ctx = { config, pool, tripCache, rest, userId: 1, authenticated: true };
  });

  afterEach(() => {
    pool.closeAll();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function openSubscription() {
    await flush();
    const socket = latestSocket();
    completeHandshake(socket);
    await flush();
    expect(socket.sentActions()).toEqual(["hs", "s"]);
    return socket;
  }

  function subscribed(socket: FakeSocket, data: object = { title: "t" }, v = 7) {
    socket.receive({ ...SUBSCRIBE_ACK, data: { v, data } });
  }

  async function loadTrip(data?: object, v?: number) {
    const read = tripCache.getEntry("tripA");
    const socket = await openSubscription();
    subscribed(socket, data, v);
    return { socket, entry: await read };
  }

  function remote(socket: FakeSocket, v: number, op: Json0Op[], seq?: unknown) {
    socket.receive({ ...remoteFrame, v, op, seq });
  }

  function ackWrite(socket: FakeSocket, v: number, op?: Json0Op[]) {
    const write = socket.sent.at(-1)!;
    expect(write.a).toBe("op");
    socket.receive({ ...remoteFrame, src: "sess", seq: write.seq, v, op });
  }

  it("measures large itinerary reads and replaces a disconnected snapshot", async () => {
    const trip = buildLargeTrip();
    let saved = trip;
    const restRead = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return saved;
    });
    ctx.rest.getTrip = restRead;
    vi.mocked(ctx.rest.getTripWithResources).mockImplementation(async () => ({
      tripPlan: await restRead(),
      geos: [],
    }));
    const args = { trip_key: "tripA" };

    const start = Date.now();
    const cold = getTrip(ctx, args);
    await vi.advanceTimersByTimeAsync(80);
    const firstSocket = await openSubscription();
    await vi.advanceTimersByTimeAsync(120);
    subscribed(firstSocket, trip);
    const concise = await cold;
    expect(concise.isError).toBeUndefined();
    const coldMs = Date.now() - start;
    expect(coldMs).toBe(200);

    const warmStart = Date.now();
    const detailed = await getTrip(ctx, { ...args, response_format: "detailed" });
    expect(detailed.isError).toBeUndefined();
    const warmMs = Date.now() - warmStart;
    expect(warmMs).toBe(0);
    expect(restRead).toHaveBeenCalledTimes(1);

    firstSocket.terminate();
    saved = { ...trip, title: "Changed while offline" };
    const recoveryStart = Date.now();
    const reconnect = getTrip(ctx, args);
    await vi.advanceTimersByTimeAsync(80);
    const secondSocket = await openSubscription();
    expect(secondSocket).not.toBe(firstSocket);
    await vi.advanceTimersByTimeAsync(120);
    subscribed(secondSocket, saved, 8);
    const recovered = await reconnect;
    const recoveryMs = Date.now() - recoveryStart;
    expect(recovered.isError).toBeUndefined();
    expect(recovered.content[0]?.text).toContain(saved.title);
    expect(recoveryMs).toBe(200);

    tripCache.invalidate(args.trip_key);
    const fallbackStart = Date.now();
    const fallback = Promise.all(
      Array.from({ length: 5 }, async () => ({
        result: await getTrip(ctx, args),
        elapsed: Date.now() - fallbackStart,
      })),
    );
    await vi.advanceTimersByTimeAsync(80);
    const slowSocket = await openSubscription();
    expect(FakeWebSocket.instances).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(4_919);
    expect(restRead).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    const fallbackRequests = restRead.mock.calls.length - 3;
    await vi.advanceTimersByTimeAsync(80);
    const reads = await fallback;
    expect(reads).toEqual(Array.from({ length: 5 }, () => ({ result: recovered, elapsed: 5_080 })));
    const fallbackP95Ms = Math.max(...reads.map(({ elapsed }) => elapsed));
    console.info({ fallbackRequests, fallbackP95Ms });
    expect(fallbackRequests).toBe(1);

    subscribed(slowSocket, { ...saved, title: "Live snapshot" }, 9);
    await flush();
    expect((await getTrip(ctx, args)).content[0]?.text).toContain("Live snapshot");
    expect(restRead).toHaveBeenCalledTimes(4);

    const conciseBytes = Buffer.byteLength(concise.content[0]!.text);
    const detailedBytes = Buffer.byteLength(detailed.content[0]!.text);
    console.info({ coldMs, warmMs, recoveryMs, conciseBytes, detailedBytes });
  });

  it.each(["before", "after"] as const)(
    "edits the added hotel after a collaborator prepend is delivered %s the write ack",
    async (delivery) => {
      const trip = structuredClone(queenstownTrip);
      const { socket, entry } = await loadTrip(trip);
      const replay = vi.spyOn(tripCache, "applyLocalOp");
      const blocksPath = ["itinerary", "sections", 1, "blocks"];
      const adding = addHotel(ctx, {
        trip_key: "tripA",
        hotel: "Beta",
        check_in: "2026-05-03",
        check_out: "2026-05-04",
      });
      await flush();
      const write = socket.sent.at(-1)!;
      expect(write).toMatchObject({ a: "op", v: 7, op: [{ p: [...blocksPath, 1] }] });
      const insert = (write.op as Json0Op[])[0]!;
      const prepend = [{ p: [...blocksPath, 0], li: { ...alpha, id: 42 } }];
      const transformed = [{ ...insert, p: [...blocksPath, 2] }];
      if (delivery === "before") {
        remote(socket, 7, prepend, write.seq);
        expect(entry.version).toBe(8);
      }
      ackWrite(socket, 8, transformed);
      const replacement = await openSubscription();
      expect(replacement).not.toBe(socket);
      if (delivery === "after") remote(socket, 7, prepend, write.seq);

      const saved = applyOp(trip, [...prepend, ...transformed]);
      subscribed(replacement, saved, 9);
      expect((await adding).isError).toBeUndefined();
      expect(replay).not.toHaveBeenCalled();

      const editing = annotatePlace(ctx, { trip_key: "tripA", place: "Beta", start_time: "09:00" });
      await flush();
      const edit = replacement.sent.at(-1)!;
      expect(edit).toMatchObject({ v: 9, op: [{ p: [...blocksPath, 2, "startTime"] }] });
      ackWrite(replacement, 9);
      expect((await editing).isError).toBeUndefined();
      const updated = await tripCache.getEntry("tripA");
      const hotels = updated.snapshot.itinerary.sections[1]!.blocks.filter(isPlaceBlock);
      expect(hotels.map(({ id }) => id)).toEqual([42, alpha.id, (insert.li as { id: number }).id]);
      expect(hotels[2]).toMatchObject({ place: { name: "Beta" }, startTime: "09:00" });
      expect(updated.version).toBe(10);
    },
  );

  it("reconciles buffered ops with the snapshot before writing and then applies a live op", async () => {
    const writing = submitOp(ctx, "tripA", async (entry, submit) => {
      expect(entry.version).toBe(11);
      expect(entry.client.version).toBe(11);
      await submit([insertTitle(entry.snapshot.title.length, "!")]);
      return entry.snapshot.title;
    });
    const socket = await openSubscription();
    remote(socket, 9, [insertTitle(2, "2")]);
    remote(socket, 7, [insertTitle(0, "t")]);
    remote(socket, 10, []);
    subscribed(socket, { title: "t" }, 8);
    remote(socket, 8, [insertTitle(1, "1")]);
    await flush();
    expect(socket.sent.at(-1)).toMatchObject({ v: 11, op: [insertTitle(3, "!")] });
    ackWrite(socket, 11);
    expect(await writing).toBe("t12!");

    remote(socket, 12, []);
    remote(socket, 13, [insertTitle(4, "?")]);
    const live = await tripCache.getEntry("tripA");
    expect(live.snapshot.title).toBe("t12!?");
    expect(live.version).toBe(14);
    expect(live.client.version).toBe(14);
    expect(latestSocket()).toBe(socket);
  });

  it.each(["buffered", "live"] as const)(
    "refetches after a gap in %s remote ops",
    async (delivery) => {
      const read = tripCache.getEntry("tripA");
      const socket = await openSubscription();
      const client = pool.get("tripA");
      if (delivery === "buffered") {
        const rejected = expect(read).rejects.toMatchObject({ code: "version_gap" });
        remote(socket, 8, [insertTitle(2, "2")]);
        subscribed(socket);
        await rejected;
      } else {
        subscribed(socket);
        const entry = await read;
        remote(socket, 8, [insertTitle(2, "2")]);
        expect(entry).toMatchObject({ snapshot: { title: "t" }, version: 7 });
      }
      remote(socket, 7, [insertTitle(1, "1")]);
      expect(pool.has("tripA")).toBe(false);
      expect(client.isSubscribed).toBe(false);
      expect(client.listenerCount("remoteOp")).toBe(0);
      expect(client.listenerCount("closed")).toBe(0);

      const replacement = await loadTrip({ title: "t12" }, 9);
      expect(replacement.socket).not.toBe(socket);
      remote(replacement.socket, 8, [insertTitle(2, "2")]);
      expect(await tripCache.getEntry("tripA")).toBe(replacement.entry);
      expect(replacement.entry).toMatchObject({ snapshot: { title: "t12" }, version: 9 });
    },
  );

  it("refreshes a concurrent read when a collaborator frame arrives before our earlier ack", async () => {
    const { socket, entry } = await loadTrip();
    const writing = submitOp(ctx, "tripA", async (locked, submit) => {
      await submit([insertTitle(1, "1")]);
      return locked.snapshot.title;
    });
    const assertion = expect(writing).resolves.toBe("t12");
    await flush();
    expect(socket.sent.at(-1)).toMatchObject({ v: 7, op: [insertTitle(1, "1")] });
    remote(socket, 8, [insertTitle(2, "2")]);
    expect(entry.client.isSubscribed).toBe(true);

    const replacement = await loadTrip({ title: "t12" }, 9);
    ackWrite(socket, 7);
    await assertion;
    expect(entry.client.version).toBe(9);
    expect(entry.client.isSubscribed).toBe(false);
    expect(await tripCache.getEntry("tripA")).toBe(replacement.entry);
  });

  it.each(["reorder places", "move place", "move block"] as const)(
    "verifies the saved block by ID after refetch for %s",
    async (tool) => {
      const trip = structuredClone(queenstownTrip);
      const section = trip.itinerary.sections[2]!;
      section.blocks.push({ id: 1, type: "place", place: { name: "Museum", place_id: "museum" } });
      const { socket } = await loadTrip(trip);
      const args = { trip_key: "tripA", place_ref: "Queenstown Gardens", position: 2 };
      const mutation =
        tool === "reorder places"
          ? reorderPlaces(ctx, { ...args, section: section.heading })
          : tool === "move place"
            ? movePlace(ctx, { ...args, target_section: section.heading })
            : moveBlock(ctx, { trip_key: args.trip_key, block: args.place_ref, after: "Museum" });
      await flush();
      const move = { p: ["itinerary", "sections", 2, "blocks", 0], lm: 1 };
      expect(socket.sent.at(-1)).toMatchObject({ v: 7, op: [move] });

      const saved = applyOp(trip, [move]);
      const blocks = saved.itinerary.sections[2]!.blocks;
      blocks.unshift({ id: 2, type: "note", text: { ops: [{ insert: "Collaborator note" }] } });
      if (tool === "move place") {
        blocks.unshift({
          id: 3,
          type: "place",
          place: { name: "Collaborator place", place_id: "collaborator-place" },
        });
      }
      saved.itinerary.sections.unshift({ ...section, id: 4, blocks: [] });
      ackWrite(socket, 8);
      subscribed(await openSubscription(), saved, 9);
      const result = await mutation;
      expect(result.isError).toBeUndefined();
      expect(result.content[0]!.text).toContain(
        tool === "reorder places" ? "position 2" : "position 3",
      );
    },
  );

  it("prepares the second batch from the live replacement entry", async () => {
    const { socket, entry: original } = await loadTrip();
    const betweenBatches = Promise.withResolvers<void>();
    const writing = submitOp(ctx, "tripA", async (entry, submit) => {
      await submit([setTitle("First batch")]);
      await betweenBatches.promise;
      expect(entry.version).toBe(10);
      expect(entry.client).toBe(pool.get("tripA"));
      expect(entry.client).not.toBe(original.client);
      expect(entry.geos).not.toBe(original.geos);
      await submit([insertTitle(entry.snapshot.title.length, "!")]);
      return entry.snapshot.title;
    });
    const assertion = expect(writing).resolves.toBe("Collaborator edit!");
    await flush();
    ackWrite(socket, 8);
    const replacement = await openSubscription();
    subscribed(replacement, { title: "First batch" }, 9);
    await flush();
    remote(replacement, 9, [setTitle("Collaborator edit")]);
    betweenBatches.resolve();
    await flush();
    expect(replacement.sent.at(-1)).toMatchObject({ v: 10 });
    ackWrite(replacement, 10);
    await assertion;
  });

  it.each([
    ["timeout", "Submit op timeout"],
    ["disconnect", "WebSocket closed"],
    ["unattributed error", "Wanderlog returned a WebSocket error."],
    ["unattributed rejection", "Wanderlog returned a WebSocket error (4002)."],
    ["rejection", "Wanderlog rejected the operation."],
    ["closed before sending", "WebSocket is not open — cannot send frame"],
  ])("reports an add_note %s without retrying the write", async (failure, message) => {
    const { socket } = await loadTrip(buildLargeTrip(4, 2));
    if (failure === "closed before sending") socket.readyState = ws.CLOSED;
    const writing = addNote(ctx, { trip_key: "tripA", day: "day 1", text: "Bring tickets" });
    await flush();
    const writes = socket.sent.filter(({ a }) => a === "op");
    expect(writes).toHaveLength(failure === "closed before sending" ? 0 : 1);

    if (failure === "timeout") await vi.advanceTimersByTimeAsync(WS_TIMEOUT_MS);
    if (failure === "disconnect") socket.terminate();
    if (failure === "rejection")
      socket.receive({ seq: writes[0]!.seq, error: "connect.sid=synthetic-private" });
    if (failure === "unattributed error")
      socket.receive({ error: { message: "private@example.test" } });
    if (failure === "unattributed rejection")
      socket.receive({ code: 4002, message: "private-trip-key" });

    const text =
      failure === "rejection" || failure === "closed before sending"
        ? message
        : `${message}\n\nThe write may have been saved. Re-read the trip with wanderlog_get_trip before retrying.`;
    await expect(writing).resolves.toEqual({
      isError: true,
      content: [{ type: "text", text }],
    });
    expect(socket.sent.filter(({ a }) => a === "op")).toEqual(writes);
  });

  it("reports a saved write and evicts the failed replacement subscription", async () => {
    const { socket } = await loadTrip();
    const writing = submitOp(ctx, "tripA", (_entry, submit) => submit([setTitle("Saved title")]));
    const assertion = expect(writing).rejects.toMatchObject({
      code: "write_saved_unverified",
      message: expect.stringContaining("saved the write"),
      hint: expect.stringContaining("wanderlog_get_trip before retrying"),
    });
    await flush();
    ackWrite(socket, 7);
    socket.terminate();
    const replacement = await openSubscription();
    replacement.receive({ error: "Refetch failed" });
    await assertion;

    expect(pool.has("tripA")).toBe(false);
    const { entry } = await loadTrip({ title: "Saved title" }, 8);
    expect(entry.snapshot.title).toBe("Saved title");
    expect(socket.sentActions()).toEqual(["hs", "s", "op"]);
  });
});

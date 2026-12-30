import { once } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it, vi } from "vitest";
import { createContext } from "../../src/context.ts";
import type { Json0Op } from "../../src/ot/apply.ts";
import { buildServer } from "../../src/server.ts";
import { buildNoteBlock, buildPlaceBlock, submitOp } from "../../src/tools/shared.ts";
import { ShareDBClient, WS_TIMEOUT_MS } from "../../src/transport/sharedb.ts";
import { isPlaceBlock } from "../../src/types.ts";
import { withPrivateTrip } from "./helpers/disposable.ts";

const SAMPLE_COUNT = 20;
const SLOW_SUBSCRIPTION_SAMPLE_COUNT = 3;
const SAMPLING_DEADLINE_MS = 140_000;
const READ_TIMEOUT_MS = 15_000;

type Phase = { startMs: number; durationMs?: number };
type Phases = { rest: Phase[]; subscriptions: Phase[] };
type Sample = Phases & { milliseconds: number; bytes: number };

function percentiles(times: number[]) {
  if (!times.length) return null;
  times.sort((a, b) => a - b);
  return {
    p50Ms: Math.round(times[Math.ceil(times.length * 0.5) - 1]!),
    p95Ms: Math.round(times[Math.ceil(times.length * 0.95) - 1]!),
  };
}

function summarizePhase(attempts: Phase[]) {
  const durations = attempts.flatMap(({ durationMs }) =>
    durationMs === undefined ? [] : [durationMs],
  );
  return {
    started: attempts.length,
    settledBeforeResponse: durations.length,
    startOffset: percentiles(attempts.map(({ startMs }) => startMs)),
    duration: percentiles(durations),
  };
}

function summarize(samples: Sample[]) {
  return {
    samples: samples.length,
    elapsed: percentiles(samples.map(({ milliseconds }) => milliseconds)),
    restPrecheck: summarizePhase(samples.flatMap(({ rest }) => rest.slice(0, 1))),
    websocketSubscribe: summarizePhase(samples.flatMap(({ subscriptions }) => subscriptions)),
    restFallback: summarizePhase(samples.flatMap(({ rest }) => rest.slice(1))),
    textBytes: [...new Set(samples.map(({ bytes }) => bytes))],
  };
}

it.runIf(process.env.WANDERLOG_RUN_LARGE_TRIP_BENCHMARK === "1")(
  "measures cold, warm and post-disconnect reads of a large private disposable trip",
  async () => {
    const samplingDeadline = performance.now() + SAMPLING_DEADLINE_MS;
    const ctx = createContext();
    ctx.config.wsTimeoutMs = Math.min(ctx.config.wsTimeoutMs ?? WS_TIMEOUT_MS, READ_TIMEOUT_MS);
    const server = buildServer(ctx);
    const mcp = new Client({ name: "large-trip-read-benchmark", version: "1" });
    let stage = "designated fixture identity";
    try {
      const fixtureKey = process.env.WANDERLOG_TRIP_KEY?.trim();
      if (!fixtureKey) throw new Error("Missing designated fixture.");
      const [user, trips, { tripPlan, geos }] = await Promise.all([
        ctx.rest.getUser(),
        ctx.rest.listTrips(),
        ctx.rest.getTripWithResources(fixtureKey),
      ]);
      const matches = trips.filter(({ title }) => title === "MCP Development Test");
      const anchor = tripPlan.itinerary.sections
        .flatMap(({ blocks }) => blocks.filter(isPlaceBlock))
        .find(({ place }) => place.name === "Taipei 101 Shopping center");
      if (
        matches.length !== 1 ||
        matches[0]?.key !== fixtureKey ||
        matches[0]?.id !== tripPlan.id ||
        tripPlan.key !== fixtureKey ||
        tripPlan.title !== "MCP Development Test" ||
        tripPlan.userId !== user.id ||
        tripPlan.privacy !== "private" ||
        tripPlan.startDate !== "2027-04-12" ||
        tripPlan.endDate !== "2027-04-14" ||
        !geos.some(({ name }) => /^taipei(?: city)?$/i.test(name)) ||
        !anchor?.place.place_id
      ) {
        throw new Error("Incorrect designated fixture.");
      }
      ctx.userId = user.id;
      ctx.authenticated = true;
      const { name, place_id, geometry, formatted_address } = anchor.place;
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      await mcp.connect(clientTransport);

      const cold: Sample[] = [];
      const warm: Sample[] = [];
      const reconnect: Sample[] = [];
      const slowSubscription: Sample[] = [];
      let detailedBytes = 0;
      stage = "private disposable trip setup";
      await withPrivateTrip(
        ctx,
        "LARGE_TRIP_READS",
        async (key, read) => {
          const fixture = await read();
          const daySections = fixture.itinerary.sections.filter(({ mode }) => mode === "dayPlan");
          expect(
            daySections.length === 14 && daySections.every(({ blocks }) => !blocks.length),
          ).toBe(true);

          stage = "seed and verify 14 days";
          const seedOps: Json0Op[] = [];
          await submitOp(ctx, key, async (entry, send) => {
            expect(isDeepStrictEqual(entry.snapshot.itinerary, fixture.itinerary)).toBe(true);
            for (const [sectionIndex, section] of entry.snapshot.itinerary.sections.entries()) {
              const day = daySections.findIndex(({ id }) => id === section.id);
              if (day === -1) continue;
              const note = buildNoteBlock(user.id, "台北行程・旅行メモ ".repeat(16));
              seedOps.push({ p: ["itinerary", "sections", sectionIndex, "blocks", 0], li: note });
              for (let stop = 1; stop <= (day < 8 ? 10 : 9); stop++) {
                const block = buildPlaceBlock(
                  { name, place_id, geometry, formatted_address },
                  user.id,
                );
                seedOps.push({
                  p: ["itinerary", "sections", sectionIndex, "blocks", stop],
                  li: block,
                });
              }
            }
            await send(seedOps);
          });
          const saved = await read();
          const savedDays = saved.itinerary.sections.filter(({ mode }) => mode === "dayPlan");
          expect(savedDays.flatMap(({ blocks }) => blocks.filter(isPlaceBlock))).toHaveLength(134);
          expect(
            savedDays.flatMap(({ blocks }) => blocks.filter(({ type }) => type === "note")),
          ).toHaveLength(14);

          let active: (Phases & { start: number }) | undefined;
          let subscriptionGate: { release: Promise<void>; snapshotReady: boolean } | undefined;
          async function timePhase<T>(phases: Phase[] | undefined, request: () => Promise<T>) {
            if (!active || !phases) return request();
            const start = performance.now();
            const phase: Phase = { startMs: start - active.start };
            phases.push(phase);
            try {
              return await request();
            } finally {
              phase.durationMs = performance.now() - start;
            }
          }

          // Reads run sequentially on one fixture. Both the pre-check and fallback call this method.
          const originalRestRead = ctx.rest.getTripWithResources.bind(ctx.rest);
          const restRead = vi
            .spyOn(ctx.rest, "getTripWithResources")
            .mockImplementation((key) => timePhase(active?.rest, () => originalRestRead(key)));
          const originalSubscribe = ShareDBClient.prototype.subscribe;
          const subscribe = vi
            .spyOn(ShareDBClient.prototype, "subscribe")
            .mockImplementation(async function (this: ShareDBClient) {
              const gate = subscriptionGate;
              const snapshot = await timePhase(active?.subscriptions, () =>
                originalSubscribe.call(this),
              );
              if (gate) {
                gate.snapshotReady = true;
                await gate.release;
              }
              return snapshot;
            });
          const readArgs = { trip_key: key };
          async function measure(): Promise<Sample> {
            const timing = { start: performance.now(), rest: [], subscriptions: [] };
            active = timing;
            try {
              const result = await mcp.callTool({
                name: "wanderlog_get_trip",
                arguments: readArgs,
              });
              const milliseconds = performance.now() - timing.start;
              const content = Array.isArray(result.content) ? result.content[0] : undefined;
              if (result.isError || content?.type !== "text" || !content.text.includes(name)) {
                throw new Error("Missing successful itinerary read.");
              }
              // A background subscription can still settle after MCP returns.
              const { rest, subscriptions } = structuredClone(timing);
              return { milliseconds, rest, subscriptions, bytes: Buffer.byteLength(content.text) };
            } finally {
              active = undefined;
            }
          }

          const originalFetch = globalThis.fetch;
          vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const timeout = AbortSignal.timeout(READ_TIMEOUT_MS);
            return originalFetch(input, {
              ...init,
              signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
            });
          });
          try {
            for (let iteration = 0; iteration < SAMPLE_COUNT; iteration++) {
              // Stop collecting while the cleanup still has time to complete.
              if (performance.now() >= samplingDeadline) {
                stage = "private disposable trip cleanup after the sampling deadline";
                return;
              }
              stage = "cold read";
              ctx.tripCache.invalidate(key);
              cold.push(await measure());
              // If the read fell back to REST, await the in-flight subscription before warm sampling.
              const live = await ctx.tripCache.getEntry(key);
              expect(isDeepStrictEqual(live.snapshot.itinerary, saved.itinerary)).toBe(true);

              stage = "warm read";
              const warmRead = await measure();
              expect(warmRead.rest).toHaveLength(0);
              expect(warmRead.subscriptions).toHaveLength(0);
              warm.push(warmRead);

              stage = "read after an abnormal socket close";
              const socket = live.client["ws"];
              if (!socket) throw new Error("Missing subscribed socket.");
              const closed = once(live.client, "closed", { signal: AbortSignal.timeout(5_000) });
              socket.terminate();
              const [code] = await closed;
              expect(code).toBe(1006);
              reconnect.push(await measure());
              const fresh = await ctx.tripCache.getEntry(key);
              expect(fresh.client === live.client).toBe(false);
              expect(isDeepStrictEqual(fresh.snapshot.itinerary, saved.itinerary)).toBe(true);
            }

            stage = "detailed response size";
            const detailed = await mcp.callTool({
              name: "wanderlog_get_trip",
              arguments: { ...readArgs, response_format: "detailed" },
            });
            const content = Array.isArray(detailed.content) ? detailed.content[0] : undefined;
            if (detailed.isError || content?.type !== "text" || !content.text.includes(name)) {
              throw new Error("Missing successful detailed read.");
            }
            detailedBytes = Buffer.byteLength(content.text);

            for (let iteration = 0; iteration < SLOW_SUBSCRIPTION_SAMPLE_COUNT; iteration++) {
              if (performance.now() >= samplingDeadline) {
                stage = "private disposable trip cleanup after the sampling deadline";
                return;
              }
              stage = "read with delayed delivery of the subscription snapshot";
              ctx.tripCache.invalidate(key);
              // Hold delivery to the cache so the reader crosses its fallback threshold.
              let releaseSnapshot!: () => void;
              const release = new Promise<void>((resolve) => {
                releaseSnapshot = resolve;
              });
              const gate = { release, snapshotReady: false };
              subscriptionGate = gate;
              try {
                const sample = await measure();
                expect(sample.rest).toHaveLength(2);
                expect(sample.subscriptions).toHaveLength(1);
                expect(gate.snapshotReady).toBe(true);
                expect(ctx.tripCache.peekSubscribed(key)).toBeUndefined();
                slowSubscription.push(sample);
              } finally {
                subscriptionGate = undefined;
                releaseSnapshot();
              }
              const fresh = await ctx.tripCache.getEntry(key);
              expect(isDeepStrictEqual(fresh.snapshot.itinerary, saved.itinerary)).toBe(true);
            }
          } finally {
            vi.unstubAllGlobals();
            subscribe.mockRestore();
            restRead.mockRestore();
          }
          stage = "private disposable trip cleanup";
        },
        "2095-12-14",
      );

      if (
        [cold, warm, reconnect].some((samples) => samples.length !== SAMPLE_COUNT) ||
        slowSubscription.length !== SLOW_SUBSCRIPTION_SAMPLE_COUNT
      ) {
        stage = "sampling deadline with incomplete samples and verified cleanup";
        throw new Error("Incomplete measurement.");
      }
      console.info(
        JSON.stringify({
          cold: summarize(cold),
          warm: summarize(warm),
          reconnect: summarize(reconnect),
          slowSubscription: summarize(slowSubscription),
          detailedBytes,
        }),
      );
    } catch {
      throw new Error(`Large-trip read benchmark failed during ${stage}.`);
    } finally {
      ctx.pool.closeAll();
      await mcp.close();
      await server.close();
    }
  },
  360_000,
);

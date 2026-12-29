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
const SAMPLING_DEADLINE_MS = 140_000;
const READ_TIMEOUT_MS = 15_000;

type Sample = { milliseconds: number; restTripReads: number; subscriptions: number; bytes: number };

function summarize(samples: Sample[]) {
  const times = samples.map(({ milliseconds }) => milliseconds).sort((a, b) => a - b);
  return {
    samples: times.length,
    p50Ms: Math.round(times[Math.ceil(times.length * 0.5) - 1]!),
    p95Ms: Math.round(times[Math.ceil(times.length * 0.95) - 1]!),
    restTripReads: samples.reduce((sum, read) => sum + read.restTripReads, 0),
    subscribeCalls: samples.reduce((sum, read) => sum + read.subscriptions, 0),
    restFallbacks: samples.filter(({ restTripReads }) => restTripReads > 1).length,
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

          // The REST method is shared by both the pre-check and fallback.
          const restRead = vi.spyOn(ctx.rest, "getTripWithResources");
          const subscribe = vi.spyOn(ShareDBClient.prototype, "subscribe");
          const readArgs = { trip_key: key };
          async function measure(): Promise<Sample> {
            const restBefore = restRead.mock.calls.length;
            const subscribeBefore = subscribe.mock.calls.length;
            const start = performance.now();
            const result = await mcp.callTool({ name: "wanderlog_get_trip", arguments: readArgs });
            const milliseconds = performance.now() - start;
            const content = Array.isArray(result.content) ? result.content[0] : undefined;
            if (result.isError || content?.type !== "text" || !content.text.includes(name)) {
              throw new Error("Missing successful itinerary read.");
            }
            return {
              milliseconds,
              restTripReads: restRead.mock.calls.length - restBefore,
              subscriptions: subscribe.mock.calls.length - subscribeBefore,
              bytes: Buffer.byteLength(content.text),
            };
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
              expect(warmRead.restTripReads).toBe(0);
              expect(warmRead.subscriptions).toBe(0);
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
          } finally {
            vi.unstubAllGlobals();
            subscribe.mockRestore();
            restRead.mockRestore();
          }
          stage = "private disposable trip cleanup";
        },
        "2095-12-14",
      );

      if ([cold, warm, reconnect].some((samples) => samples.length !== SAMPLE_COUNT)) {
        stage = "sampling deadline with incomplete samples and verified cleanup";
        throw new Error("Incomplete measurement.");
      }
      console.info({
        cold: summarize(cold),
        warm: summarize(warm),
        reconnect: summarize(reconnect),
        detailedBytes,
      });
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

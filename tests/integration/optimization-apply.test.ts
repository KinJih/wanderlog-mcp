import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it } from "vitest";
import { createContext } from "../../src/context.ts";
import { buildServer } from "../../src/server.ts";
import { localClockMinutes } from "../../src/tools/shared.ts";
import type { OptimizationSchedule } from "../../src/tools/optimization-solver.ts";
import { isPlaceBlock } from "../../src/types.ts";
import { withPrivateTrip } from "./helpers/disposable.ts";

it("applies, verifies, and undoes a private disposable trip optimization", async () => {
  const ctx = createContext();
  const dir = await mkdtemp(join(tmpdir(), "wanderdog-optimization-apply-"));
  ctx.config.enableOptimization = true;
  ctx.config.backupDir = join(dir, "backups");
  const server = buildServer(ctx);
  const client = new Client({ name: "optimization-apply-test", version: "1" });
  let stage = "designated fixture identity";
  try {
    const fixtureKey = process.env.WANDERLOG_TRIP_KEY;
    if (!fixtureKey) throw new Error("Missing designated fixture.");
    const [user, trips, { tripPlan, geos }] = await Promise.all([
      ctx.rest.getUser(),
      ctx.rest.listTrips(),
      ctx.rest.getTripWithResources(fixtureKey),
    ]);
    const matches = trips.filter((trip) => trip.title === "MCP Development Test");
    const anchor = tripPlan.itinerary.sections
      .flatMap((section) => section.blocks)
      .find(
        (block) =>
          block && isPlaceBlock(block) && block.place.name === "Taipei 101 Shopping center",
      );
    if (
      matches.length !== 1 ||
      matches[0]?.key !== fixtureKey ||
      matches[0].id !== tripPlan.id ||
      tripPlan.key !== fixtureKey ||
      tripPlan.title !== "MCP Development Test" ||
      tripPlan.userId !== user.id ||
      tripPlan.privacy !== "private" ||
      tripPlan.startDate !== "2027-04-12" ||
      tripPlan.endDate !== "2027-04-14" ||
      !geos.some((geo) => /^taipei(?: city)?$/i.test(geo.name)) ||
      !anchor ||
      !isPlaceBlock(anchor) ||
      !anchor.place.place_id
    ) {
      throw new Error("Incorrect designated fixture.");
    }
    ctx.userId = user.id;

    stage = "MCP tool metadata";
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const previewTool = "wanderlog_optimize_itinerary";
    const applyTool = "wanderlog_apply_itinerary_optimization";
    const { tools } = await client.listTools();
    expect(tools.find(({ name }) => name === previewTool)?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find(({ name }) => name === applyTool)?.annotations?.readOnlyHint).toBe(false);

    stage = "private disposable trip setup";
    await withPrivateTrip(ctx, "OPTIMIZATION_APPLY", async (tripKey, read) => {
      async function call(name: string, args: Record<string, unknown> = {}, reject = false) {
        const response = await client.callTool({ name, arguments: { trip_key: tripKey, ...args } });
        expect(!!response.isError, name).toBe(reject);
        const [content] = (response.content ?? []) as { type: string; text?: string }[];
        const text = content?.type === "text" && content.text;
        if (!text) throw new Error("Missing MCP tool text.");
        return text;
      }

      stage = "disposable place and note seed";
      await call("wanderlog_batch_add_places", {
        places: [{ place_id: anchor.place.place_id, day: "day 1" }],
        preview: false,
      });
      for (const day of ["day 1", "day 2"]) {
        await call("wanderlog_add_note", { day, text: "Keep this note after optimization" });
      }
      const before = await read();
      const args = { days: [{ day: "day 1", start: "00:00", end: "23:59" }] };
      const originalPlace = before.itinerary.sections
        .find((section) => section.mode === "dayPlan" && section.date === "2095-12-01")
        ?.blocks.find(isPlaceBlock);
      if (!originalPlace) throw new Error("Missing seeded disposable place.");
      expect(originalPlace.startTime == null && originalPlace.endTime == null).toBe(true);

      stage = "read-only optimization and approval";
      const text = await call(previewTool, args);
      expect(text.includes(tripKey) || text.includes(fixtureKey)).toBe(false);
      const proposal = JSON.parse(text) as OptimizationSchedule & { approval_token?: string };
      const approvalToken = proposal.approval_token;
      const stop = proposal.after?.days[0]?.stops[0];
      if (!approvalToken || stop?.startMinute == null || stop.endMinute == null) {
        throw new Error("Missing approval or proposed time.");
      }
      expect(isDeepStrictEqual((await read()).itinerary, before.itinerary)).toBe(true);

      stage = "approved apply";
      const approved = { ...args, approval_token: approvalToken };
      const applyText = await call(applyTool, approved);
      expect(applyText.includes(tripKey) || applyText.includes(approvalToken)).toBe(false);
      const { status, backup_id: backupId } = JSON.parse(applyText) as {
        status?: string;
        backup_id?: string;
      };
      expect(status).toBe("applied");
      if (!backupId) throw new Error("Missing safety backup.");

      stage = "persisted optimization and untargeted blocks";
      const saved = await read();
      const expected = structuredClone(before.itinerary);
      const expectedPlace = expected.sections
        .flatMap((section) => section.blocks)
        .find((block) => block?.id === originalPlace.id);
      const savedPlace = saved.itinerary.sections
        .flatMap((section) => section.blocks)
        .find((block) => block?.id === originalPlace.id);
      if (
        !expectedPlace ||
        !savedPlace ||
        !isPlaceBlock(expectedPlace) ||
        !isPlaceBlock(savedPlace)
      ) {
        throw new Error("Missing persisted disposable place.");
      }
      expect(localClockMinutes(savedPlace.startTime)).toBe(stop.startMinute);
      expect(localClockMinutes(savedPlace.endTime)).toBe(stop.endMinute);
      expectedPlace.startTime = savedPlace.startTime;
      expectedPlace.endTime = savedPlace.endTime;
      expect(isDeepStrictEqual(saved.itinerary, expected)).toBe(true);

      stage = "single-use approval";
      const replay = JSON.parse(await call(applyTool, approved, true)) as { status?: string };
      expect(replay.status).toBe("stale");
      expect(isDeepStrictEqual((await read()).itinerary, saved.itinerary)).toBe(true);

      stage = "safety backup and operation history";
      const diff = JSON.parse(await call("wanderlog_diff_backup", { backup_id: backupId })) as {
        blocks: { change: string }[];
      };
      expect(diff.blocks.map(({ change }) => change)).toEqual(["modified"]);
      const history = JSON.parse(await call("wanderlog_list_operations")) as {
        operations: { operation_id: string }[];
      };
      const operationId = history.operations[0]?.operation_id;
      if (!operationId) throw new Error("Missing undo operation.");

      stage = "undo and authoritative verification";
      const undo = { operation_id: operationId };
      const undoPreview = await call("wanderlog_undo_operation", undo);
      const undoToken = /preview_token: ([0-9a-f]{64})/.exec(undoPreview)?.[1];
      if (!undoToken) throw new Error("Missing undo approval.");
      expect(isDeepStrictEqual((await read()).itinerary, saved.itinerary)).toBe(true);
      await call("wanderlog_undo_operation", { ...undo, preview: false, preview_token: undoToken });
      expect(isDeepStrictEqual((await read()).itinerary, before.itinerary)).toBe(true);
      stage = "private disposable trip cleanup";
    });
  } catch {
    throw new Error(`Optimization apply integration test failed during ${stage}.`);
  } finally {
    ctx.pool.closeAll();
    await client.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 240000);

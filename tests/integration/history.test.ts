import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { it, expect } from "vitest";
import { createContext } from "../../src/context.ts";
import { buildServer } from "../../src/server.ts";
import { withPrivateTrip } from "./helpers/disposable.ts";

it("copies between disposable trips, compares backups and undoes the batch", async () => {
  const ctx = createContext();
  const server = buildServer(ctx);
  const client = new Client({ name: "history-test", version: "1" });
  const dir = await mkdtemp(join(tmpdir(), "wanderdog-history-"));
  ctx.config.backupDir = join(dir, "backups");
  try {
    ctx.userId = (await ctx.rest.getUser()).id;
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    async function call(name: string, args: Record<string, unknown>, failure = false) {
      const result = await client.callTool({ name: "wanderlog_" + name, arguments: args });
      expect(!!result.isError, name).toBe(failure);
      return (result.content as { text: string }[])[0]!.text;
    }
    function token(text: string) {
      const value = text.match(/preview_token: ([0-9a-f]{64})/)?.[1];
      expect(!!value).toBe(true);
      return value;
    }
    await withPrivateTrip(ctx, "SOURCE", async (source_trip_key, source) => {
      await call("add_place", {
        trip_key: source_trip_key,
        day: "day 1",
        place: "Taipei 101",
        start_time: "10:00",
        end_time: "11:00",
        note: "台北",
      });
      await call("add_note", { trip_key: source_trip_key, day: "day 2", text: "測試第二天" });
      const before = await source();
      await withPrivateTrip(ctx, "DEST", async (trip_key, read) => {
        const initial = await read();
        const backup_id = JSON.parse(await call("backup_trip", { trip_key })).backup_id;
        const copy = {
          trip_key,
          source_trip_key,
          items: [
            { source_day: "day 1", target_day: "day 2" },
            { source_day: "day 2", target_day: "day 1" },
          ],
        };
        const preview_token = token(await call("copy_between_trips", copy));
        expect(isDeepStrictEqual((await read()).itinerary, initial.itinerary)).toBe(true);
        await call("copy_between_trips", { ...copy, preview: false, preview_token });
        const copied = await read();
        const blocks = copied.itinerary.sections
          .filter((s) => s.mode === "dayPlan")
          .map((s) => s.blocks[0]?.type);
        expect(blocks).toEqual(["note", "place"]);
        const compare_backup_id = JSON.parse(await call("backup_trip", { trip_key })).backup_id;
        const diff = JSON.parse(await call("diff_backup", { trip_key, backup_id }));
        const archived = JSON.parse(
          await call("diff_backup", { trip_key, backup_id, compare_backup_id }),
        );
        expect(diff.blocks.map((b: { change: string }) => b.change)).toEqual(["added", "added"]);
        expect(isDeepStrictEqual(diff.blocks, archived.blocks)).toBe(true);
        const originalIds = new Set(
          before.itinerary.sections.flatMap((s) => s.blocks.map((b) => b.id)),
        );
        expect(
          copied.itinerary.sections
            .filter((s) => s.mode === "dayPlan")
            .every((s) => s.blocks.every((b) => !originalIds.has(b.id))),
        ).toBe(true);
        const history = await call("list_operations", { trip_key });
        const operation_id = JSON.parse(history).operations[0]?.operation_id;
        expect(!!operation_id).toBe(true);
        const undo = { trip_key, operation_id };
        const approval = token(await call("undo_operation", undo));
        expect(isDeepStrictEqual((await read()).itinerary, copied.itinerary)).toBe(true);
        await call("undo_operation", { ...undo, preview: false, preview_token: approval });
        expect(isDeepStrictEqual((await read()).itinerary, initial.itinerary)).toBe(true);
        await call("undo_operation", undo, true);
        expect(isDeepStrictEqual((await source()).itinerary, before.itinerary)).toBe(true);
      });
    });
  } finally {
    ctx.pool.closeAll();
    await client.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 300000);

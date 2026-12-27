import { withPrivateTrip } from "./helpers/disposable.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { it, expect } from "vitest";
import { createContext } from "../../src/context.ts";
import { buildServer } from "../../src/server.ts";

it("previews and applies one approved day rename on a disposable private trip", async () => {
  const ctx = createContext();
  const server = buildServer(ctx);
  const client = new Client({ name: "preview-test", version: "1" });
  try {
    ctx.userId = (await ctx.rest.getUser()).id;
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    await withPrivateTrip(ctx, "PREVIEW", async (trip_key, readTrip) => {
      async function read() {
        return (await readTrip()).itinerary.sections.find((s) => s.mode === "dayPlan")!.heading;
      }
      const before = await read();
      const args = { trip_key, day: "day 1", heading: "預覽核對" };
      const name = "wanderlog_rename_day";
      const preview = await client.callTool({ name, arguments: { ...args, preview: true } });
      const preview_token = JSON.stringify(preview.content).match(
        /preview_token: ([0-9a-f]{64})/,
      )?.[1];
      expect(!!preview_token).toBe(true);
      expect(await read()).toEqual(before);
      expect(
        (await client.callTool({ name, arguments: { ...args, preview: false, preview_token } }))
          .isError,
      ).not.toBe(true);
      expect(await read()).toBe(args.heading);
      expect(
        (await client.callTool({ name: "wanderlog_check_conflicts", arguments: { trip_key } }))
          .isError,
      ).not.toBe(true);
    });
  } finally {
    ctx.pool.closeAll();
    await client.close();
    await server.close();
  }
}, 180000);

import { isDeepStrictEqual } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { it, expect } from "vitest";
import { createContext } from "../../src/context.ts";
import { buildServer } from "../../src/server.ts";

it.runIf(process.env.WANDERLOG_LIVE_EXPORT === "1" && !!process.env.WANDERLOG_TRIP_KEY)(
  "exports all three formats through MCP with a read-only private fixture",
  async () => {
    const ctx = createContext();
    const server = buildServer(ctx);
    const client = new Client({ name: "export-test", version: "1" });
    try {
      const trip_key = process.env.WANDERLOG_TRIP_KEY!;
      const user = await ctx.rest.getUser();
      const candidates = (await ctx.rest.listTrips()).filter(
        (t) => t.title === "MCP Development Test",
      );
      expect(candidates.length === 1 && candidates[0]?.key === trip_key).toBe(true);
      const { tripPlan: before, geos } = await ctx.rest.getTripWithResources(trip_key);
      expect(
        before.key === trip_key &&
          before.title === "MCP Development Test" &&
          before.userId === user.id &&
          before.privacy === "private" &&
          before.startDate === "2027-04-12" &&
          before.endDate === "2027-04-14" &&
          geos.some((g) => /Taipei|台北|臺北/.test(g.name)) &&
          before.itinerary.sections.some((s) =>
            s.blocks.some(
              (b) =>
                b.type === "place" &&
                "place" in b &&
                (b.place as { name: string }).name === "Taipei 101 Shopping center",
            ),
          ),
      ).toBe(true);
      const [a, b] = InMemoryTransport.createLinkedPair();
      await server.connect(a);
      await client.connect(b);
      for (const format of ["markdown", "csv", "ics"]) {
        const result = await client.callTool({
          name: "wanderlog_export_itinerary",
          arguments: { trip_key, format },
        });
        expect(!!result.isError).toBe(false);
        const page = JSON.parse((result.content as { text: string }[])[0]!.text);
        const text: string = page.text;
        expect(text.includes("Taipei 101 Shopping center")).toBe(true);
        expect(
          [
            trip_key,
            before.viewKey,
            before.editKey,
            before.suggestKey,
            ctx.config.cookieHeader,
          ].some((secret) => secret && text.includes(secret)),
        ).toBe(false);
      }
      ctx.tripCache.invalidate(trip_key);
      const ws = await ctx.tripCache.get(trip_key);
      const after = await ctx.rest.getTrip(trip_key);
      expect(
        isDeepStrictEqual(before.itinerary, ws.itinerary) &&
          isDeepStrictEqual(before.itinerary, after.itinerary),
      ).toBe(true);
    } finally {
      ctx.pool.closeAll();
      await client.close();
      await server.close();
    }
  },
  180000,
);

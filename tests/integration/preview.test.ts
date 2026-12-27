import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { it, expect } from "vitest";
import { createContext } from "../../src/context.ts";
import { buildServer } from "../../src/server.ts";

it("previews and applies one approved day rename on a disposable private trip", async () => {
  const ctx = createContext();
  const title = "WANDERDOG_TEST_PREVIEW_" + crypto.randomUUID();
  const server = buildServer(ctx);
  const client = new Client({ name: "preview-test", version: "1" });
  let created: { key: string; id: number } | undefined;
  try {
    ctx.userId = (await ctx.rest.getUser()).id;
    const [geo] = await ctx.rest.geoAutocomplete("Taipei");
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    expect((await ctx.rest.listTrips()).some((t) => t.title === title)).toBe(false);
    const trip = await ctx.rest.createTrip({
      title,
      privacy: "private",
      geoIds: [geo!.id],
      startDate: "2095-12-01",
      endDate: "2095-12-02",
    });
    expect(trip.title === title && !!trip.key && trip.key !== process.env.WANDERLOG_TRIP_KEY).toBe(
      true,
    );
    created = trip;
    const trip_key = trip.key;
    async function read() {
      const t = await ctx.rest.getTrip(trip_key);
      expect(
        t.key === trip_key &&
          t.id === trip.id &&
          t.title === title &&
          t.userId === ctx.userId &&
          t.privacy === "private",
      ).toBe(true);
      ctx.tripCache.invalidate(trip_key);
      const ws = await ctx.tripCache.get(trip_key);
      expect(ws.itinerary).toEqual(t.itinerary);
      return t.itinerary.sections.find((s) => s.mode === "dayPlan")!.heading;
    }
    const before = await read();
    expect((await ctx.rest.listTrips()).filter((t) => t.title === title).length).toBe(1);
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
  } finally {
    ctx.pool.closeAll();
    if (created) {
      const saved = await ctx.rest.getTrip(created.key);
      expect(
        saved.id === created.id &&
          saved.key === created.key &&
          saved.title === title &&
          saved.userId === ctx.userId &&
          saved.privacy === "private",
      ).toBe(true);
      await ctx.rest.deleteTrip(created.key);
      expect(
        (await ctx.rest.listTrips()).some((t) => t.key === created?.key || t.title === title),
      ).toBe(false);
      console.info("Verified temporary trip removal");
    }
    await client.close();
    await server.close();
  }
}, 180000);

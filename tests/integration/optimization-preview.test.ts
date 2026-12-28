import { isDeepStrictEqual } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it } from "vitest";
import { withPrivateTrip } from "./helpers/disposable.ts";
import { batchAddPlaces } from "../../src/tools/batch-add-places.ts";
import { createContext } from "../../src/context.ts";
import { buildServer } from "../../src/server.ts";
import { isPlaceBlock } from "../../src/types.ts";

it("checks the designated private fixture and previews an optimization through MCP", async () => {
  const ctx = createContext();
  ctx.config.enableOptimization = true;
  const server = buildServer(ctx);
  const client = new Client({ name: "optimization-preview-test", version: "1" });
  const tripKey = process.env.WANDERLOG_TRIP_KEY;
  let stage = "fixture identity";
  try {
    if (!tripKey) throw new Error("Configure the designated test trip before running this test.");
    const [user, trips, { tripPlan, geos }] = await Promise.all([
      ctx.rest.getUser(),
      ctx.rest.listTrips(),
      ctx.rest.getTripWithResources(tripKey),
    ]);
    const matches = trips.filter((trip) => trip.title === "MCP Development Test");
    const anchor = tripPlan.itinerary.sections
      .flatMap((section) => section.blocks)
      .find(
        (block) =>
          block && isPlaceBlock(block) && block.place.name === "Taipei 101 Shopping center",
      );
    expect(
      Boolean(
        matches.length === 1 &&
        matches[0]?.key === tripKey &&
        matches[0]?.id === tripPlan.id &&
        tripPlan.key === tripKey &&
        tripPlan.title === "MCP Development Test" &&
        tripPlan.userId === user.id &&
        tripPlan.privacy === "private" &&
        tripPlan.startDate === "2027-04-12" &&
        tripPlan.endDate === "2027-04-14" &&
        anchor &&
        isPlaceBlock(anchor) &&
        anchor.place.place_id &&
        geos.some((geo) => /^taipei(?: city)?$/i.test(geo.name)),
      ),
    ).toBe(true);
    ctx.userId = user.id;
    stage = "MCP tool discovery";
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const tool = (await client.listTools()).tools.find(
      ({ name }) => name === "wanderlog_optimize_itinerary",
    );
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    stage = "private disposable trip setup";
    await withPrivateTrip(ctx, "OPTIMIZATION_PREVIEW", async (key, read) => {
      if (!anchor || !isPlaceBlock(anchor)) throw new Error("Missing verified anchor place.");
      const [other] = await ctx.rest.searchPlacesAutocomplete({
        input: "Chiang Kai-shek Memorial Hall",
        sessionToken: crypto.randomUUID(),
        location: { latitude: 25.04, longitude: 121.54 },
        radius: 15000,
      });
      expect(!!other?.place_id && other.place_id !== anchor.place.place_id).toBe(true);
      const seeded = await batchAddPlaces(ctx, {
        trip_key: key,
        places: [anchor.place.place_id, other!.place_id].map((place_id) => ({
          place_id,
          day: "day 1",
        })),
        preview: false,
      });
      expect(!seeded.isError).toBe(true);
      const before = await read();

      stage = "MCP preview";
      const preview = await client.callTool({
        name: "wanderlog_optimize_itinerary",
        arguments: { trip_key: key, days: [{ day: "day 1", start: "00:00", end: "23:59" }] },
      });
      expect(!preview.isError).toBe(true);
      expect(JSON.stringify(preview.content).includes(key)).toBe(false);
      expect(JSON.stringify(preview.content).includes("directionsLookups")).toBe(true);

      stage = "REST and fresh WebSocket comparison";
      expect(isDeepStrictEqual((await read()).itinerary, before.itinerary)).toBe(true);
      stage = "private disposable trip cleanup";
    });
  } catch {
    throw new Error(`Designated private trip test failed during ${stage}.`);
  } finally {
    ctx.pool.closeAll();
    await client.close();
    await server.close();
  }
}, 180000);

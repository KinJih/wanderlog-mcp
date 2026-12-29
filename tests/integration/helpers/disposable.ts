import { isDeepStrictEqual } from "node:util";
import { expect } from "vitest";
import type { AppContext } from "../../../src/context.ts";

export async function withPrivateTrip(
  ctx: AppContext,
  feature: string,
  run: (
    key: string,
    read: () => Promise<import("../../../src/types.ts").TripPlan>,
  ) => Promise<void>,
  endDate = "2095-12-02",
) {
  const title = "WANDERDOG_TEST_" + feature + "_" + crypto.randomUUID();
  const [geo] = await ctx.rest.geoAutocomplete("Taipei");
  const original = await ctx.rest.listTrips();
  expect(original.some((t) => t.title === title)).toBe(false);
  const trip = await ctx.rest.createTrip({
    title,
    privacy: "private",
    geoIds: [geo!.id],
    startDate: "2095-12-01",
    endDate,
  });
  const { key, id } = trip;
  async function verified() {
    expect(
      !!key &&
        key !== process.env.WANDERLOG_TRIP_KEY &&
        !original.some((t) => t.key === key || t.id === id),
    ).toBe(true);
    const t = await ctx.rest.getTrip(key);
    expect(
      t.key === key &&
        t.id === id &&
        t.title === title &&
        !!ctx.userId &&
        t.userId === ctx.userId &&
        t.privacy === "private",
    ).toBe(true);
    return t;
  }
  async function read() {
    const t = await verified();
    ctx.tripCache.invalidate(key);
    const ws = await ctx.tripCache.get(key);
    expect(isDeepStrictEqual(ws.itinerary, t.itinerary)).toBe(true);
    return t;
  }
  async function unique() {
    const matches = (await ctx.rest.listTrips()).filter((t) => t.title === title);
    expect(matches.length === 1 && matches[0]?.key === key && matches[0]?.id === id).toBe(true);
  }
  try {
    await read();
    await unique();
    await run(key, read);
  } finally {
    ctx.tripCache.invalidate(key);
    await verified();
    await unique();
    await ctx.rest.deleteTrip(key);
    expect((await ctx.rest.listTrips()).some((t) => t.key === key || t.title === title)).toBe(
      false,
    );
  }
}

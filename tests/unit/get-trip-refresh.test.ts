// Adapted from shaikhspeare/wanderlog-mcp PR #93 (8056607, MIT)
import { describe, expect, it } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { getTrip } from "../../src/tools/get-trip.ts";
import type { TripPlan } from "../../src/types.ts";

function makeContext(): { ctx: AppContext; calls: string[] } {
  const calls: string[] = [];
  const trip = {
    title: "Refresh test",
    startDate: "2030-05-10",
    endDate: "2030-05-10",
    days: 1,
    placeCount: 0,
    itinerary: { sections: [] },
  } as unknown as TripPlan;
  const ctx = {
    tripCache: {
      invalidate: (key: string) => calls.push(`invalidate:${key}`),
      read: async (key: string) => {
        calls.push(`read:${key}`);
        return trip;
      },
    },
  } as unknown as AppContext;
  return { ctx, calls };
}

describe("getTrip refresh", () => {
  it("reads the live copy by default", async () => {
    const { ctx, calls } = makeContext();
    await getTrip(ctx, { trip_key: "T" });
    expect(calls).toEqual(["read:T"]);
  });

  it("drops the live copy before reading when refresh is set", async () => {
    const { ctx, calls } = makeContext();
    const result = await getTrip(ctx, { trip_key: "T", refresh: true });
    expect(result.isError).toBeUndefined();
    expect(calls).toEqual(["invalidate:T", "read:T"]);
  });
});

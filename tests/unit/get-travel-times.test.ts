import { afterEach, describe, expect, it, vi } from "vitest";
import { WanderlogAuthError, WanderlogNetworkError } from "../../src/errors.ts";
import { getTravelTimes } from "../../src/tools/get-travel-times.ts";
import type { Block, PlaceBlock, Section, DistanceInfo, TripResources } from "../../src/types.ts";
import { bookingTrip, mockBookingContext, place } from "./helpers/booking-fixtures.ts";

const route = {
  route: { duration: { value: 300, text: "5 min" }, distance: { value: 1000, text: "1 km" } },
};
const day = { day: "day 1" };
function stop(name: string, lng = 0): PlaceBlock {
  return {
    type: "place",
    id: name.charCodeAt(0),
    place: { ...place(name), geometry: { location: { lat: 0, lng } } },
  };
}
const a = stop("Park"),
  b = stop("Cafe", 1),
  c = stop("Museum", 2);

function setup(blocks: Block[] = [a, b], hotels: Block[] = []) {
  const section: Section = {
    id: 1,
    heading: "Day",
    type: "normal",
    mode: "dayPlan",
    date: "2025-11-13",
    blocks,
  };
  const trip = bookingTrip(section, { type: "hotels", blocks: hotels });
  const { ctx, cache, entry, submit } = mockBookingContext(trip);
  const resources = vi.fn(async (): Promise<TripResources> => ({}));
  const lookup = vi.fn(async (): Promise<DistanceInfo> => ({ driving: route }));
  Object.assign(ctx.rest, { getTripResources: resources, getDistanceInfo: lookup });
  async function run(args: Omit<Parameters<typeof getTravelTimes>[1], "trip_key"> = day) {
    const before = structuredClone(entry.snapshot);
    const pending = getTravelTimes(ctx, { trip_key: trip.key, ...args });
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(cache.read).toHaveBeenCalledWith(trip.key);
    expect(cache.getEntry).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(entry.snapshot).toStrictEqual(before);
    return result;
  }
  vi.useFakeTimers();
  return { run, resources, lookup };
}

describe("wanderlog_get_travel_times", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  it.each([
    ["cached", route, 0],
    [
      "negative distance",
      { route: { ...route.route, distance: { value: -1, text: "-1 m" } } },
      0,
      "distance unavailable",
    ],
    ["missing", undefined, 1],
    ["empty", { route: null }, 1],
    ["invalid", { route: { duration: { value: -1, text: "unknown" } } }, 1],
  ] as const)(
    "reads a %s route without changing the trip",
    async (_, hit, calls, distance = "1 km") => {
      const { run, resources, lookup } = setup();
      resources.mockResolvedValue({
        distancesBetweenPlaces: hit ? { '["Park","Cafe","driving"]': hit } : {},
      });
      const result = await run();
      expect(result.isError).toBeFalsy();
      expect(lookup).toHaveBeenCalledTimes(calls);
      const text = result.content[0]!.text;
      expect(text).toContain(
        "Wanderlog route data (Google-based routing, typical conditions, no live traffic)",
      );
      expect(text).toContain(`Park → Cafe (driving): 5 min (${distance})`);
    },
  );

  it.each([
    [false, "no route data"],
    [true, "no route data (lookup failed) - network"],
  ] as const)(
    "excludes straight-line estimates and continues after a miss (failure %s)",
    async (failed, message) => {
      const { run, lookup } = setup([a, b, c]);
      if (failed) lookup.mockRejectedValueOnce(new WanderlogNetworkError("offline"));
      else lookup.mockResolvedValueOnce({});
      const text = (await run()).content[0]!.text;
      expect(text).toContain(message);
      expect(text).toContain("\nESTIMATE (straight-line, not a route): 111.19 km");
      expect(text).toContain("walking at about 4.8 km/h. Actual routes are longer");
      expect(text).toContain("Cafe → Museum (driving): 5 min");
      expect(text).toContain("Total route time: ~5 min (1 of 2 legs)");
      expect(text).toContain("excluded from route totals");
    },
  );

  it.each([
    [{ ...b, place: place("Cafe") }, "no coordinates for an estimate", 2],
    [stop("Cafe", 181), "no coordinates for an estimate", 2],
    [{ ...b, place: { ...b.place, place_id: "" } }, "ESTIMATE (straight-line", 0],
  ] as const)("keeps both legs through %o", async (middle, message, calls) => {
    const { run, lookup } = setup([a, middle, c]);
    lookup.mockResolvedValueOnce({});
    const text = (await run()).content[0]!.text;
    expect(lookup).toHaveBeenCalledTimes(calls);
    expect(text).toContain("Park → Cafe");
    expect(text).toContain("Cafe → Museum");
    expect(text).toContain(message);
    if (calls) expect(text).toContain("Total route time: ~5 min (1 of 2 legs)");
  });

  it("limits skipped blocks and keeps the route summary", async () => {
    const notes = Array.from({ length: 500 }, (_, id) => ({ type: "note" as const, id }));
    const { run } = setup([...notes, a, b]);
    const text = (await run()).content[0]!.text;
    expect(text.match(/^Skipped /gm)).toHaveLength(10);
    expect(text).toContain("(490 more skipped)");
    expect(text).toContain("Total route time:");
    expect(text.length).toBeLessThanOrEqual(8000);
  });

  it.each([
    [
      { ...b, place: { name: "Cafe\nTotal: fake\t" + "x".repeat(100), place_id: "" } },
      "Cafe Total: fake " + "x".repeat(42) + "…",
    ],
    [{ type: "note", id: 3 }, "not a place"],
  ] as const)("skips %o with a reason", async (block, reason) => {
    const { run, resources } = setup([a, a, block]);
    const text = (await run()).content[0]!.text;
    expect(text).toContain("Skipped");
    expect(text).toContain(reason);
    expect(text).toContain("Fewer than two usable stops");
    expect(resources).not.toHaveBeenCalled();
  });

  it("uses the saved mode when cached resources are unavailable", async () => {
    const { run, resources, lookup } = setup([a, { ...b, travelMode: "transit" }]);
    resources.mockRejectedValueOnce(new WanderlogNetworkError("offline"));
    lookup.mockResolvedValue({ transit: route });
    expect((await run()).content[0]!.text).toContain("Park → Cafe (transit): 5 min");
  });

  it("resolves a single pair in the requested direction and mode", async () => {
    const { run, lookup } = setup([a, b, c]);
    lookup.mockResolvedValue({ walking: route });
    const result = await run({ from: "Museum", to: "Park", mode: "walking" });
    expect(lookup).toHaveBeenCalledExactlyOnceWith("Museum", "Park");
    expect(result.content[0]!.text).toContain("Museum → Park (walking): 5 min");
  });

  it.each([true, false])(
    "uses hotel calendar dates and deduplicates stops (include_hotel %s)",
    async (include_hotel) => {
      const hotel = (name: string, start: number) => ({
        ...stop(name),
        hotel: {
          checkIn: `2025-11-${start}T15:00:00Z`,
          checkOut: `2025-11-${start + 1}T10:00:00Z`,
          travelerNames: [],
          confirmationNumber: null,
        },
      });
      const { run, lookup } = setup([a, a, b], [hotel("Inn", 12), hotel("Lodge", 13)]);
      await run({ day: "Nov 13", include_hotel });
      expect(lookup.mock.calls).toEqual(
        include_hotel
          ? [
              ["Inn", "Park"],
              ["Park", "Cafe"],
              ["Cafe", "Lodge"],
            ]
          : [["Park", "Cafe"]],
      );
    },
  );

  it("paces directions requests and caps the day at 15 legs", async () => {
    const { run, lookup } = setup(Array.from({ length: 18 }, (_, i) => stop(String(i))));
    const start = Date.now();
    expect((await run()).content[0]!.text).toContain("Only the first 15 legs");
    expect(lookup).toHaveBeenCalledTimes(15);
    expect(Date.now() - start).toBe(14 * 400);
  });

  it.each(["resources", "lookup"] as const)(
    "surfaces authentication errors from %s",
    async (source) => {
      const mock = setup();
      mock[source].mockRejectedValueOnce(new WanderlogAuthError());
      expect((await mock.run()).isError).toBe(true);
    },
  );
});

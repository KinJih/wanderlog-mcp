import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TripCache } from "../../src/cache/trip-cache.ts";
import type { OptimizationSchedule } from "../../src/tools/optimization-solver.ts";
import {
  optimizeItinerary,
  optimizeItineraryInputSchema,
  type OptimizationInput,
} from "../../src/tools/optimize-itinerary.ts";
import type { DistanceInfo, PlaceBlock, TripResources } from "../../src/types.ts";
import { bookingTrip, mockBookingContext, place } from "./helpers/booking-fixtures.ts";

const first = "2027-02-10";
const second = "2027-02-11";
const hotel = "VESSEL HOTEL CAMPANA SUSUKINO";
const days = [{ day: first }, { day: second }];
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function visit(name: string, startTime?: string, endTime?: string): PlaceBlock {
  return {
    id: 0,
    type: "place",
    place: { ...place(name), geometry: { location: { lat: 43, lng: 141 } } },
    startTime,
    endTime,
  };
}

function day(date: string, ...blocks: PlaceBlock[]) {
  return { type: "normal", mode: "dayPlan", heading: "Sapporo", date, blocks };
}

function route(minutes: number) {
  return {
    route: {
      duration: { value: minutes * 60, text: "" },
      distance: { value: 100, text: "" },
    },
  };
}

function setup(...sections: Parameters<typeof bookingTrip>) {
  const trip = bookingTrip(...sections);
  let id = 0;
  for (const section of trip.itinerary.sections) {
    for (const block of section.blocks) block.id = ++id;
  }
  const { ctx, cache, entry, client } = mockBookingContext(trip);
  Object.assign(cache, { peekSubscribed: () => undefined });
  const resources = vi.fn(async (): Promise<TripResources> => ({}));
  const lookup = vi.fn(async (_from: string, _to: string): Promise<DistanceInfo> => {
    return { transit: route(32) };
  });
  Object.assign(ctx.rest, { getTripResources: resources, getDistanceInfo: lookup });
  async function preview(input: Omit<OptimizationInput, "trip_key">) {
    const result = await optimizeItinerary(ctx, { trip_key: trip.key, mode: "transit", ...input });
    return JSON.parse(result.content[0]!.text) as OptimizationSchedule & {
      approval_token?: string;
      assumptions: string[];
      directionsLookups: number;
    };
  }
  return { preview, resources, lookup, cache, trip, ctx, entry, client };
}

async function finish<T>(request: Promise<T>) {
  await vi.runAllTimersAsync();
  return request;
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("saved schedule diagnostics", () => {
  it("attributes the missed lunch to its window, not the 09:00 and 11:00 stops", async () => {
    const cafe = "Espresso D'Works";
    const park = "Shiroi Koibito Park";
    const end = "Mount Moiwa Ropeway Entrance";
    const { preview } = setup(
      day(second, visit(cafe, "09:00"), visit(park, "11:00", "13:30"), visit(end)),
    );
    const result = await finish(
      preview({
        days: [
          {
            day: second,
            start: "09:00",
            end: "21:30",
            first_place: cafe,
            last_place: end,
            max_walking_meters: 5000,
            breaks: [{ name: "Lunch", start: "11:30", end: "13:30", duration_minutes: 60 }],
          },
        ],
        stops: [
          { place: cafe, fixed: true, duration_minutes: 75 },
          { place: park, fixed: false, duration_minutes: 150 },
        ],
      }),
    );
    expect(result.issues).toMatchObject([{ stage: "before", code: "break_window" }]);
    expect(result.before.days[0]?.stops[1]).toMatchObject({ startMinute: 660, endMinute: 810 });
    expect(result.after?.days[0]?.stops[0]?.startMinute).toBe(540);
    expect(result.after?.days[0]?.breaks[0]?.startMinute).toBe(690);
  });

  it("keeps a lunch conflict and a later independent fixed appointment conflict", async () => {
    const { preview } = setup(
      day(first, visit("Lunch clash", "11:00", "13:30")),
      day(second, visit("A", "09:00"), visit("B", "10:00")),
    );
    const result = await finish(
      preview({
        days: [
          {
            day: first,
            breaks: [{ name: "Lunch", start: "11:30", end: "13:30", duration_minutes: 60 }],
          },
          { day: second },
        ],
      }),
    );
    expect(result.issues.filter((issue) => issue.stage === "before")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ date: first, code: "break_window" }),
        expect.objectContaining({ date: second, code: "fixed_time", stopId: "3" }),
      ]),
    );
  });

  it("attributes an overnight reservation overlapping a reachable morning visit", async () => {
    const { preview } = setup(day(first), day(second, visit("Early", "00:30", "01:30")));
    const result = await preview({
      days: [
        {
          day: first,
          end: "02:00",
          breaks: [{ name: "Booking", start: "23:00", end: "01:00", duration_minutes: 120 }],
        },
        { day: second, start: "00:00" },
      ],
    });
    expect(result.issues.filter((issue) => issue.stage === "before")).toMatchObject([
      { date: first, code: "break_window" },
    ]);
    expect(result.after).toBeNull();
  });

  it.each([true, false])("distinguishes a genuinely late saved visit (fixed %s)", async (fixed) => {
    const { preview } = setup(day(first, visit("A", "09:00"), visit("B", "10:00")));
    const input = { days: [{ day: first }], stops: [{ place: "B", fixed }] };
    const result = await finish(preview(input));
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        stage: "before",
        stopId: "2",
        code: fixed ? "fixed_time" : "saved_time",
      }),
    );
  });
});

describe("selected place references", () => {
  it("scopes exact, substring and ordinal matching to selected days", async () => {
    const { preview } = setup(
      { type: "hotels", blocks: [visit(hotel)] },
      day("2027-02-09", visit("Odori"), visit(hotel)),
      day(first, visit(hotel), visit("Odori Park")),
      day(second, visit("Tower")),
      day("2027-02-17", visit(hotel)),
    );
    const result = await finish(
      preview({
        days: [{ day: first, first_place: hotel, last_place: "odori" }, { day: second }],
        allow_day_changes: true,
        stops: [{ place: "1st vessel on day 2", duration_minutes: 15 }],
      }),
    );
    expect(result.after?.days[0]?.stops[0]).toMatchObject({ id: "1", endMinute: 555 });
  });

  it.each(["odori on day 2", "1st odori on 2027-02-11"])(
    "scopes %s before exact matches",
    async (place) => {
      const { preview } = setup(day(first, visit("Odori")), day(second, visit("Odori Park")));
      const result = await finish(preview({ days, stops: [{ place, duration_minutes: 15 }] }));
      expect(result.after?.days.map((day) => day.activeMinutes)).toEqual([60, 15]);
    },
  );

  it("uses a fallback label when a day heading is null", async () => {
    const { entry, preview } = setup(day(first, visit("Park"), visit("Park")));
    Object.assign(entry.snapshot.itinerary.sections[0]!, { heading: null });
    await expect(preview({ days: [{ day: first }], stops: [{ place: "Park" }] })).rejects.toThrow(
      /2 places.*Untitled day/,
    );
  });

  it("identifies the missing field and day even if another selected day matches", async () => {
    const { preview } = setup(day(first, visit("Park")), day(second, visit("Tower")));
    const input = { days: [{ day: first, first_place: "Tower" }, { day: second }] };
    await expect(preview(input)).rejects.toThrow(/first_place "Tower".*0 places.*2027-02-10/);
    await expect(preview({ days, stops: [{ place: "Castle" }] })).rejects.toThrow(
      /stops.*Castle.*0 places.*selected days/,
    );
  });

  it("lists all selected candidates with dates, headings and block positions", async () => {
    const { preview } = setup(day(first, visit("Park"), visit("Park")), day(second, visit("Park")));
    await expect(preview({ days, stops: [{ place: "Park" }] })).rejects.toThrow(
      /Park.*3 places.*2027-02-10, Sapporo, block 1.*block 2.*2027-02-11/,
    );
    const result = await preview({
      days,
      stops: [{ place: "2nd Park on day 1", duration_minutes: 15 }],
    });
    expect(result.after?.days[0]?.activeMinutes).toBe(75);
  });
});

describe("local visit start windows", () => {
  it.each([
    { earliest: "9:00" },
    { latest: "24:00" },
    { earliest: "12:60" },
    { earliest: "14:00", latest: "13:59" },
  ])("rejects invalid bounds %j", (bounds) => {
    expect(() =>
      optimizeItineraryInputSchema.parse({
        trip_key: "trip",
        days,
        stops: [{ place: "Park", ...bounds }],
      }),
    ).toThrow();
  });

  it("keeps proposed times for untimed fixed stops out of the saved edits", async () => {
    const { preview, cache, entry } = setup(day(first, visit("Park")));
    Object.assign(cache, { peekSubscribed: () => entry });
    const result = await preview({
      days: [{ day: first }],
      stops: [{ place: "Park", fixed: true, earliest: "12:00", latest: "12:00" }],
    });
    expect(result.after?.days[0]?.stops).toMatchObject([{ startMinute: 720 }]);
    expect(result).toMatchObject({
      approval_status: "The proposal requires no itinerary changes.",
    });
    expect(result).not.toHaveProperty("approval_token");
  });

  it("reorders visits, waits and allows finishing after the latest start", async () => {
    const { preview } = setup(day(first, visit("Tanukikoji", "10:00"), visit("Nijo Market")));
    const result = await finish(
      preview({
        days: [{ day: first }],
        stops: [
          { place: "Tanukikoji", fixed: false, earliest: "14:00", latest: "14:00" },
          { place: "Nijo Market", latest: "12:00" },
        ],
      }),
    );
    expect(result.after?.days[0]?.stops).toMatchObject([
      { id: "2", startMinute: 540 },
      { id: "1", startMinute: 840, endMinute: 900 },
    ]);
  });

  it.each([
    ["09:00", { earliest: "10:00" }, "stop_window"],
    [undefined, { latest: "08:59" }, "stop_window"],
    [undefined, { earliest: "20:30" }, "day_window"],
  ] as const)("reports infeasibility for %s and %j", async (start, bounds, code) => {
    const { preview } = setup(day(first, visit("Park", start)));
    const result = await preview({ days: [{ day: first }], stops: [{ place: "Park", ...bounds }] });
    expect(result.after).toBeNull();
    expect(result.issues).toContainEqual(
      expect.objectContaining({ stage: "after", stopId: "1", code }),
    );
  });
});

describe("lodging protection", () => {
  it.each([
    ["Hotel Chocolat", "store", false],
    ["Innisfree", "store", false],
    ["Mountain Inn", "inn", true],
    ["Sakura Guest House", "guest_house", true],
    ["札幌ホテル", undefined, true],
    ["Lakeside", "inn", true],
    ["Sakura", "guest_house", true],
  ] as const)("classifies %s with forced relocation", async (name, type, pinned) => {
    const block = visit(name);
    if (type) block.place.types = [type];
    const { preview } = setup(day(first, block), day(second));
    const result = await preview({
      days: [{ day: first, max_stops: 0 }, { day: second }],
      allow_day_changes: true,
      stops: [{ place: name, fixed: false }],
    });
    expect(result.after === null).toBe(pinned);
    expect(result.assumptions.some((note) => note.includes("Lodging stop"))).toBe(pinned);
    if (!pinned) expect(result.after?.days[1]?.stops).toMatchObject([{ id: "1" }]);
  });

  it("preserves a booking's saved times even with conflicting metadata and fixed false", async () => {
    const stay = visit("Stay", "15:00", "16:00");
    stay.hotel = { checkIn: null, checkOut: null, travelerNames: [], confirmationNumber: null };
    stay.place.types = ["store"];
    const { preview } = setup(day(first, stay), day(second));
    const result = await preview({
      days,
      allow_day_changes: true,
      stops: [{ place: "Stay", fixed: false }],
    });
    expect(result.after?.days[0]?.stops).toMatchObject([{ startMinute: 900, endMinute: 960 }]);
    expect(result.assumptions).toContainEqual(expect.stringMatching(/Lodging stop 1/));
  });

  it("ignores null and malformed hotel blocks and keeps valid hotel identifiers", async () => {
    const { entry, preview } = setup(day(first, visit("Stay")), day(second), {
      type: "hotels",
      blocks: [visit("Stay")],
    });
    const hotels = entry.snapshot.itinerary.sections[2]!;
    Object.assign(hotels, { blocks: [null, {}, { type: "place", place: null }, ...hotels.blocks] });
    const result = await preview({
      days: [{ day: first, max_stops: 0 }, { day: second }],
      allow_day_changes: true,
    });
    expect(result.after).toBeNull();
    expect(result.assumptions).toContainEqual(expect.stringMatching(/Lodging stop 1/));
  });

  it.each(["name", "type", "section", "booking"])("pins lodging by %s", async (source) => {
    const stay = visit(source === "name" ? hotel : "Vessel");
    if (source === "type") stay.place.types = ["lodging"];
    if (source === "booking")
      stay.hotel = { checkIn: null, checkOut: null, travelerNames: [], confirmationNumber: null };
    const hotels = { type: "hotels", blocks: source === "section" ? [visit("Vessel")] : [] };
    const { preview } = setup(day(first, stay, visit("Park")), day(second), hotels);
    const result = await finish(
      preview({
        days: [{ day: first, max_stops: 1 }, { day: second }],
        allow_day_changes: true,
        stops: [{ place: stay.place.name, fixed: false }],
      }),
    );
    expect(result.after?.days.map((item) => item.stops.map((stop) => stop.id))).toEqual([
      ["1"],
      ["2"],
    ]);
    expect(result.assumptions).toContainEqual(expect.stringMatching(/Lodging stop 1.*2027-02-10/));
  });
});

describe("bounded preview reads", () => {
  it("uses a subscription that warms during a stalled REST fallback for both previews", async () => {
    const { ctx, client, trip, preview } = setup(day(first, visit("A")));
    const getTrip = vi.fn(() => new Promise(() => {}));
    Object.assign(ctx.rest, {
      getTrip,
      getTripWithResources: async () => ({ tripPlan: trip, geos: [] }),
    });
    Object.assign(client, {
      on: vi.fn(),
      snapshotVersion: 1,
      subscribe: async () => {
        await delay(6000);
        return trip;
      },
    });
    ctx.tripCache = new TripCache(ctx.rest, ctx.pool);
    const input = { days: [{ day: first }] };
    const initial = preview(input);
    await vi.advanceTimersByTimeAsync(5000);
    expect(getTrip).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(4000);
    const later = await preview(input);
    expect(later.after).toBeTruthy();
    await vi.advanceTimersByTimeAsync(1000);
    const earlier = await initial;
    expect(earlier.after).toEqual(later.after);
    expect(earlier.approval_token).toBeTruthy();
    expect(later.approval_token).toBeTruthy();
    expect(earlier.approval_token).not.toBe(later.approval_token);
  });

  it("bounds aggregate directions traffic without blocking unrelated trips", async () => {
    const { ctx, cache, lookup, preview, trip } = setup(day(first, visit("One")));
    const trips = Array.from({ length: 22 }, (_, i) =>
      bookingTrip(day(first, ...["A", "B", "C"].map((name) => visit(name + i)))),
    );
    for (const item of trips) cache.read.mockResolvedValueOnce(item);
    const starts: number[] = [];
    let active = 0;
    let peak = 0;
    lookup.mockImplementation(async () => {
      starts.push(Date.now());
      peak = Math.max(peak, ++active);
      await delay(1200);
      active--;
      return { walking: route(9), transit: route(12) };
    });
    const jobs = trips.map((_, i) =>
      optimizeItinerary(ctx, {
        trip_key: String(i),
        days: [{ day: first }],
        mode: i % 2 ? "walking" : "transit",
      }),
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect((await preview({ days: [{ day: first }] })).after).toBeTruthy();
    expect(cache.read).toHaveBeenCalledWith(trip.key);
    await finish(Promise.all(jobs));
    expect(peak).toBe(3);
    expect(starts.slice(1).every((time, i) => time - starts[i]! >= 400)).toBe(true);
  });

  it("coalesces all-mode directions across trips without mixing mode results", async () => {
    const { ctx, preview, lookup } = setup(day(first, visit("A"), visit("B")));
    lookup.mockResolvedValue({ walking: route(9), transit: route(12) });
    const [transit, walking] = await finish(
      Promise.all([
        preview({ days: [{ day: first }] }),
        optimizeItinerary(ctx, { trip_key: "other", days: [{ day: first }], mode: "walking" }),
      ]),
    );
    expect(transit.after?.travelMinutes).toBe(12);
    expect(JSON.parse(walking.content[0]!.text).after.travelMinutes).toBe(9);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("shares concurrent reads and releases settled entries", async () => {
    const { preview, resources, lookup, cache, trip } = setup(
      day(first, visit("A"), visit("B"), visit("C")),
    );
    cache.read.mockImplementation(async () => {
      await delay(1500);
      return trip;
    });
    resources.mockImplementation(async () => {
      await delay(500);
      return { distancesBetweenPlaces: { '["A","B","transit"]': route(5) } };
    });
    let active = 0;
    let peak = 0;
    lookup.mockImplementation(async () => {
      peak = Math.max(peak, ++active);
      await delay(1200);
      active--;
      return { transit: route(10) };
    });
    const input = { days: [{ day: first }] };
    const a = preview(input);
    await vi.advanceTimersByTimeAsync(500);
    const [left, right] = await finish(Promise.all([a, preview(input)]));
    expect(left).toEqual(right);
    expect(left.before.travelMinutes).toBe(15);
    expect(cache.read).toHaveBeenCalledOnce();
    expect(resources).toHaveBeenCalledOnce();
    expect(lookup).toHaveBeenCalledTimes(5);
    expect(peak).toBe(3);
    await finish(preview(input));
    expect(cache.read).toHaveBeenCalledTimes(2);
    expect(lookup).toHaveBeenCalledTimes(10);
  });

  it("bounds stalled routes and permits a fresh attempt", async () => {
    const { preview, lookup } = setup(day(first, visit("A"), visit("B")));
    lookup.mockImplementation(() => new Promise(() => {}));
    const start = Date.now();
    const input = { days: [{ day: first }] };
    const results = await finish(Promise.all([preview(input), preview(input)]));
    expect(results.map((plan) => plan.after?.estimatedLegs)).toEqual([1, 1]);
    expect(Date.now() - start).toBeLessThan(5000);
    expect(lookup).toHaveBeenCalledTimes(2);
    lookup.mockResolvedValue({ transit: route(12) });
    expect((await finish(preview(input))).after?.travelMinutes).toBe(12);
  });

  it("gives late previews their own wait when the first trip deadline expires", async () => {
    const { preview, cache, trip } = setup(day(first, visit("A")));
    cache.read.mockImplementation(async () => {
      await delay(11000);
      return trip;
    });
    const input = { days: [{ day: first }] };
    const early = expect(preview(input)).rejects.toMatchObject({
      code: "optimization_trip_unavailable",
    });
    await vi.advanceTimersByTimeAsync(9000);
    const late = preview(input);
    await vi.advanceTimersByTimeAsync(2000);
    await early;
    expect((await late).after).toBeTruthy();
    expect(cache.read).toHaveBeenCalledOnce();
  });

  it("bounds a hung shared trip read without poisoning the next preview", async () => {
    const { preview, cache } = setup(day(first, visit("A")));
    cache.read.mockImplementationOnce(() => new Promise(() => {}));
    const input = { days: [{ day: first }] };
    const results = await finish(Promise.allSettled([preview(input), preview(input)]));
    expect(results.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    expect(cache.read).toHaveBeenCalledOnce();
    expect((await preview(input)).after).toBeTruthy();
  });
});

describe("final route verification", () => {
  function appointments(date: string) {
    return day(
      date,
      ...[0, 3, 1, 4, 2, 5].map((hour) =>
        visit(`${date}-${hour}`, `${10 + hour}:00`, `${10 + hour}:30`),
      ),
    );
  }

  it("rechecks changed winners until all six-stop routes exceed 405 active minutes", async () => {
    const visits = ["A", "B", "C", "D", "E", "F"].map((name, i) => {
      const block = visit(name);
      block.place.geometry = { location: { lat: 43 + i * 0.0001, lng: 141 } };
      return block;
    });
    const { preview, lookup, cache, entry } = setup(day(first, ...visits));
    Object.assign(cache, { peekSubscribed: () => entry });
    lookup.mockResolvedValue({ transit: route(10) });
    const result = await finish(preview({ days: [{ day: first, max_active_minutes: 405 }] }));
    expect(result.directionsLookups).toBe(30);
    expect(result.after).toBeNull();
    expect(result).not.toHaveProperty("approval_token");
  });

  it("withholds approval when a changed winner still needs lookups after the cumulative budget", async () => {
    const { preview, lookup, cache, entry } = setup(
      day(first, ...["A", "B", "C", "D", "E", "F", "G"].map((name) => visit(name))),
    );
    Object.assign(cache, { peekSubscribed: () => entry });
    lookup.mockResolvedValue({ transit: route(10) });
    const result = await finish(preview({ days: [{ day: first, max_active_minutes: 475 }] }));
    expect(result.directionsLookups).toBe(30);
    expect(result.after?.estimatedLegs).toBeGreaterThan(0);
    expect(result).not.toHaveProperty("approval_token");
    expect(result).toMatchObject({
      approval_status: expect.stringContaining("Routing budget exhausted"),
    });
  });

  it.each(["unavailable", "failed"])(
    "prefers a known baseline when the shorter reverse route is %s",
    async (status) => {
      const { preview, lookup } = setup(day(first, visit("A"), visit("B")));
      lookup.mockImplementation(async (from) => {
        if (from === "A") return { transit: route(10) };
        if (status === "failed") throw new Error("network");
        return {};
      });
      const result = await finish(preview({ days: [{ day: first }] }));
      expect(result.directionsLookups).toBe(2);
      expect(result.after).toMatchObject({ estimatedLegs: 0, travelMinutes: 10 });
      expect(result.after?.days[0]?.legs).toEqual(result.before.days[0]?.legs);
    },
  );

  it.each([1000, 499])(
    "uses reserved lookups and strictly enforces a %i meter walking cap",
    async (limit) => {
      const { preview, lookup } = setup(appointments(first));
      lookup.mockResolvedValue({ walking: route(10) });
      const result = await finish(
        preview({ days: [{ day: first, max_walking_meters: limit }], mode: "walking" }),
      );
      expect(result.directionsLookups).toBeGreaterThan(15);
      if (limit < 500) expect(result.after).toBeNull();
      else
        expect(result.after).toMatchObject({
          estimatedLegs: 0,
          days: [{ walkingMeters: 500, travelMinutes: 50 }],
        });
    },
  );

  it.each([1, 2])("verifies and rescores the winning legs across %i day(s)", async (count) => {
    const { preview, lookup } = setup(appointments(first), appointments(second));
    lookup.mockResolvedValue({ transit: route(20) });
    const result = await finish(preview({ days: days.slice(0, count) }));
    expect(result.directionsLookups).toBeGreaterThan(15);
    expect(result.directionsLookups).toBeLessThanOrEqual(15 + 5 * count);
    expect(new Set(lookup.mock.calls.map((args) => JSON.stringify(args))).size).toBe(
      result.directionsLookups,
    );
    expect(result.after).toMatchObject({ estimatedLegs: 0, travelMinutes: count * 100 });
    for (const item of result.after!.days) {
      expect(item.activeMinutes).toBe(280);
      expect(item.legs.every(({ leg }) => leg.source === "known")).toBe(true);
    }
  });

  it("recomputes walking distance and flexible starts from verified routes", async () => {
    const { preview, lookup } = setup(
      day(first, ...["A", "B", "C", "D", "E", "F"].map((name) => visit(name))),
    );
    lookup.mockImplementation(async () => ({
      walking: route(lookup.mock.calls.length <= 15 ? 30 : 10),
    }));
    const result = await finish(preview({ days: [{ day: first }], mode: "walking" }));
    expect(result.directionsLookups).toBeGreaterThan(15);
    expect(result.after?.estimatedLegs).toBe(0);
    const proposed = result.after!.days[0]!;
    expect(proposed.walkingMeters).toBe(500);
    expect(proposed.travelMinutes).toBeLessThan(150);
    expect(proposed.stops.at(-1)?.endMinute).toBe(540 + 360 + proposed.travelMinutes!);
  });

  it("keeps the routed baseline when verification removes the apparent savings", async () => {
    const { preview, lookup } = setup(
      day(first, ...["A", "B", "C", "D", "E", "F"].map((name) => visit(name))),
    );
    lookup.mockImplementation(async () => ({
      transit: route(lookup.mock.calls.length <= 15 ? 10 : 50),
    }));
    const result = await finish(preview({ days: [{ day: first }] }));
    expect(result.directionsLookups).toBeGreaterThan(15);
    expect(result.after).toMatchObject({ estimatedLegs: 0, travelMinutes: 50 });
    expect(result.after?.days[0]?.legs).toEqual(result.before.days[0]?.legs);
  });

  it("discards a proposal when real travel makes a fixed appointment unreachable", async () => {
    const { preview, lookup } = setup(appointments(first));
    lookup.mockImplementation(async (from, to) => ({
      transit: route(from.endsWith("-2") && to.endsWith("-3") ? 45 : 10),
    }));
    const result = await finish(preview({ days: [{ day: first }] }));
    expect(result.directionsLookups).toBeGreaterThan(15);
    expect(result.after).toBeNull();
    expect(result.issues).toContainEqual(
      expect.objectContaining({ stage: "after", code: "fixed_time" }),
    );
  });
});

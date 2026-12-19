import { describe, expect, it } from "vitest";
import type { CacheEntry } from "../../src/cache/trip-cache.ts";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import {
  addFlight,
  addFlightInputSchema,
  editFlight,
  getBlockJson,
  resolveFlightRef,
} from "../../src/tools/flights.ts";
import { buildFlightBlock, sectionInsertOp } from "../../src/tools/shared.ts";
import type { Block, FlightBlock, PlaceData, PlaceSuggestion, TripPlan } from "../../src/types.ts";

const airportPlace = (name: string, city: string, id: string): PlaceData => ({
  name,
  place_id: id,
  geometry: { location: { lat: 41.97, lng: -87.9 } },
  types: ["airport"],
  address_components: [
    { long_name: city, short_name: city, types: ["locality", "political"] },
    { long_name: "United States", short_name: "US", types: ["country", "political"] },
  ],
});

function flight(id: number, from: string, to: string, number = 123, date = "2030-05-21"): Block {
  return {
    id,
    type: "flight",
    flightInfo: { airline: { iata: "XY", name: "Example Air" }, number },
    depart: {
      type: "depart",
      date,
      time: "08:10",
      airport: { iata: from, name: `${from} airport` },
    },
    arrive: { type: "arrive", date, time: "11:20", airport: { iata: to, name: `${to} airport` } },
  } as Block;
}

function fixture(flights: Block[] = [flight(1, "DEN", "SEA"), flight(2, "SEA", "BOS")]): TripPlan {
  return {
    id: 1,
    key: "trip",
    title: "Flight test",
    userId: 1,
    privacy: "private",
    startDate: "2030-05-19",
    endDate: "2030-05-24",
    days: 6,
    placeCount: 1,
    schemaVersion: 2,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    contributors: [],
    itinerary: {
      sections: [
        {
          id: 10,
          type: "flights",
          mode: "placeList",
          heading: "Flights",
          date: null,
          blocks: flights,
        },
        {
          id: 20,
          type: "normal",
          mode: "dayPlan",
          heading: "",
          date: "2030-05-19",
          blocks: [
            {
              id: 30,
              type: "place",
              place: {
                name: "Example Hotel",
                place_id: "ChIJ_hotel",
                geometry: { location: { lat: 41.88, lng: -87.63 } },
              },
            },
          ],
        },
      ],
    },
  };
}

function makeFakeContext(
  trip: TripPlan,
  options: {
    predictions?: Record<string, PlaceSuggestion[]>;
    places?: Record<string, PlaceData>;
  } = {},
): { ctx: AppContext; submittedOps: Json0Op[][]; currentTrip: () => TripPlan; queries: string[] } {
  const entry: CacheEntry = { snapshot: structuredClone(trip), version: 1, geos: [] };
  const submittedOps: Json0Op[][] = [];
  const queries: string[] = [];
  const client = {
    isSubscribed: true,
    version: 1,
    async submit(ops: Json0Op[]) {
      submittedOps.push(ops);
      this.version += 1;
    },
  };
  const ctx = {
    userId: 42,
    pool: { get: () => client },
    tripCache: {
      get: async () => entry.snapshot,
      getEntry: async () => entry,
      applyLocalOp: (_tripKey: string, ops: Json0Op[], version: number) => {
        entry.snapshot = applyOp(entry.snapshot, ops);
        entry.version = version;
      },
      invalidate: () => {},
    },
    rest: {
      searchPlacesAutocomplete: async ({ input }: { input: string }) => {
        queries.push(input);
        return options.predictions?.[input] ?? [];
      },
      getPlaceDetails: async (placeId: string) => options.places![placeId]!,
    },
  } as unknown as AppContext;
  return { ctx, submittedOps, currentTrip: () => entry.snapshot, queries };
}

const text = (result: { content: Array<{ text: string }> }) => result.content[0]!.text;

describe("buildFlightBlock", () => {
  it("matches the shape of a flight added in the Wanderlog web app", () => {
    const block = buildFlightBlock(42, {
      airline: { iata: "EX", icao: "SMP", name: "Sample Airways" },
      number: 456,
      depart: { date: "2030-05-19", time: "09:30", airport: { iata: "ORD" } },
      arrive: { date: "2030-05-19", time: "11:05", airport: { iata: "DEN" } },
    }) as unknown as Record<string, unknown>;

    expect(Object.keys(block)).toEqual([
      "id",
      "type",
      "flightInfo",
      "depart",
      "arrive",
      "addedBy",
      "text",
      "travelerNames",
      "confirmationNumber",
      "attachments",
    ]);
    expect(block.flightInfo).toEqual({
      airline: { iata: "EX", icao: "SMP", name: "Sample Airways", localizedName: "Sample Airways" },
      number: 456,
    });
    expect(block.depart).toMatchObject({ type: "depart", date: "2030-05-19", time: "09:30" });
    expect(block.arrive).toMatchObject({ type: "arrive", date: "2030-05-19", time: "11:05" });
    expect(block.addedBy).toEqual({ type: "user", userId: 42 });
    expect(block.text).toEqual({ ops: [{ insert: "\n" }] });
    expect(block.travelerNames).toEqual([]);
    expect(block.confirmationNumber).toBe("");
  });

  it("omits the ICAO code when none is given", () => {
    const block = buildFlightBlock(1, {
      airline: { iata: "XY", name: "Example Air" },
      number: 123,
      depart: { date: "2030-05-21", time: "08:10" },
      arrive: { date: "2030-05-21", time: "11:20" },
    }) as FlightBlock;
    expect(block.flightInfo?.airline).toEqual({
      iata: "XY",
      name: "Example Air",
      localizedName: "Example Air",
    });
  });
});

describe("sectionInsertOp for flights", () => {
  it("appends to the existing Flights section", () => {
    const trip = fixture();
    const block = flight(3, "BOS", "ORD", 789, "2030-05-24");
    const next = applyOp(trip, [sectionInsertOp(trip, "flights", block)]);
    expect(next.itinerary.sections[0]!.blocks.map((b) => b.id)).toEqual([1, 2, 3]);
  });

  it("creates a Flights section when the trip has none", () => {
    const trip = fixture();
    trip.itinerary.sections.shift();
    const next = applyOp(trip, [sectionInsertOp(trip, "flights", flight(3, "BOS", "ORD"))]);
    const section = next.itinerary.sections.find((s) => s.type === "flights")!;
    expect(section.heading).toBe("Flights");
    expect(section.blocks).toHaveLength(1);
  });
});

describe("resolveFlightRef", () => {
  it("treats a shared flight number as ambiguous until a route is given", () => {
    const trip = fixture();
    expect(resolveFlightRef(trip, "XY123").kind).toBe("ambiguous");
    const leg = resolveFlightRef(trip, "XY 123 SEA-BOS");
    expect(leg.kind).toBe("unique");
    expect(leg.kind === "unique" && leg.match.block.id).toBe(2);
    const byOneAirport = resolveFlightRef(trip, "XY123 from DEN");
    expect(byOneAirport.kind === "unique" && byOneAirport.match.block.id).toBe(1);
  });

  it("resolves a unique code with or without a space", () => {
    const trip = fixture([flight(5, "ORD", "DEN", 456)]);
    trip.itinerary.sections[0]!.blocks[0] = {
      ...trip.itinerary.sections[0]!.blocks[0]!,
      flightInfo: { airline: { iata: "EX", name: "Sample Airways" }, number: 456 },
    } as Block;
    expect(resolveFlightRef(trip, "EX456").kind).toBe("unique");
    expect(resolveFlightRef(trip, "ex 456").kind).toBe("unique");
    expect(resolveFlightRef(trip, "the flight").kind).toBe("unique");
  });

  it("falls back to place references for non-flight refs", () => {
    const result = resolveFlightRef(fixture(), "Example Hotel");
    expect(result.kind === "unique" && result.match.block.type).toBe("place");
  });
});

describe("addFlightInputSchema", () => {
  it("validates codes and airports", () => {
    const base = {
      trip_key: "trip",
      airline_name: "Demo Airlines",
      from_airport: "BOS",
      to_airport: "ORD",
      depart_date: "2030-05-24",
      depart_time: "07:15",
      arrive_date: "2030-05-24",
      arrive_time: "09:40",
    };
    const ok = (overrides: Record<string, string>) =>
      Object.entries({ ...base, flight: "ZZ789", ...overrides }).every(
        ([key, value]) =>
          (addFlightInputSchema as Record<string, { safeParse(v: unknown): { success: boolean } }>)[
            key
          ]!.safeParse(value).success,
      );
    expect(ok({})).toBe(true);
    expect(ok({ flight: "ZZ 789" })).toBe(true);
    expect(ok({ flight: "Demo Airlines 789" })).toBe(false);
    expect(ok({ from_airport: "Boston" })).toBe(false);
    expect(ok({ depart_time: "24:10" })).toBe(false);
  });
});

describe("addFlight", () => {
  const predictions: Record<string, PlaceSuggestion[]> = {
    "BOS airport": [
      { description: "Harbor Hotel", place_id: "hotel", types: ["lodging"] },
      { description: "Boston Logan International Airport", place_id: "bos", types: ["airport"] },
    ],
    "ORD airport": [{ description: "Chicago Airport", place_id: "ord", types: ["airport"] }],
  };
  const places: Record<string, PlaceData> = {
    bos: airportPlace("Boston Logan International Airport", "Boston", "bos"),
    ord: airportPlace("Chicago O'Hare International Airport", "Chicago", "ord"),
  };
  const args = {
    trip_key: "trip",
    flight: "ZZ 789",
    airline_name: "Demo Airlines",
    airline_icao: "dmo",
    from_airport: "bos",
    to_airport: "ORD",
    depart_date: "2030-05-24",
    depart_time: "07:15",
    arrive_date: "2030-05-24",
    arrive_time: "09:40",
    confirmation_number: "ABC123",
  };

  it("adds a flight with airports pinned to airport places", async () => {
    const fake = makeFakeContext(fixture(), { predictions, places });
    const result = await addFlight(fake.ctx, args);

    expect(result.isError).toBeUndefined();
    expect(text(result)).toContain("BOS (Boston Logan International Airport) 2030-05-24 07:15");
    expect(fake.queries.sort()).toEqual(["BOS airport", "ORD airport"]);
    expect(fake.submittedOps).toHaveLength(1);
    expect(fake.submittedOps[0]![0]!.p).toEqual(["itinerary", "sections", 0, "blocks", 2]);

    const added = fake.currentTrip().itinerary.sections[0]!.blocks[2] as FlightBlock;
    expect(added.flightInfo).toEqual({
      airline: { iata: "ZZ", icao: "DMO", name: "Demo Airlines", localizedName: "Demo Airlines" },
      number: 789,
    });
    expect(added.depart).toMatchObject({
      type: "depart",
      date: "2030-05-24",
      time: "07:15",
      airport: { iata: "BOS", name: "Boston Logan International Airport", cityName: "Boston" },
    });
    expect(added.depart?.airport?.googlePlace?.name).toBe("Boston Logan International Airport");
    expect(added.arrive?.airport?.iata).toBe("ORD");
    expect(added.confirmationNumber).toBe("ABC123");
  });

  it.each([
    { arrive_date: args.depart_date, arrive_time: "00:30" },
    { arrive_date: args.depart_date, arrive_time: args.depart_time },
    { arrive_date: "2030-05-23", arrive_time: "23:30" },
  ])("requires confirmation for non-increasing local timestamps: %o", async (arrival) => {
    const fake = makeFakeContext(fixture(), { predictions, places });
    const times = { ...args, ...arrival };
    const refused = await addFlight(fake.ctx, times);
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("allow_local_time_reversal: true");
    expect(fake.queries).toHaveLength(0);
    expect(fake.submittedOps).toHaveLength(0);

    const accepted = await addFlight(fake.ctx, { ...times, allow_local_time_reversal: true });
    expect(accepted.isError).toBeUndefined();
    expect(
      (fake.currentTrip().itinerary.sections[0]!.blocks.at(-1) as FlightBlock).arrive,
    ).toMatchObject({ date: arrival.arrive_date, time: arrival.arrive_time });
  });

  it("accepts an explicit next-day arrival without a time-zone override", async () => {
    const fake = makeFakeContext(fixture(), { predictions, places });
    const result = await addFlight(fake.ctx, {
      ...args,
      arrive_date: "2030-05-25",
      arrive_time: "01:30",
    });
    expect(result.isError).toBeUndefined();
  });

  it("uses the search override for the airport pin", async () => {
    const fake = makeFakeContext(fixture(), {
      predictions: { ...predictions, "Boston Logan airport": predictions["BOS airport"]! },
      places,
    });
    await addFlight(fake.ctx, { ...args, from_airport_search: "Boston Logan airport" });
    expect(fake.queries).toContain("Boston Logan airport");
  });

  it("refuses to add the same flight twice", async () => {
    const fake = makeFakeContext(fixture(), { predictions, places });
    await addFlight(fake.ctx, args);
    const again = await addFlight(fake.ctx, args);
    expect(again.isError).toBe(true);
    expect(text(again)).toContain("already in the trip");
    expect(fake.submittedOps).toHaveLength(1);
  });

  it("reports an airport that cannot be found without submitting", async () => {
    const fake = makeFakeContext(fixture(), { predictions: {}, places });
    const result = await addFlight(fake.ctx, args);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('No airport found for "BOS airport"');
    expect(fake.submittedOps).toHaveLength(0);
  });
});

describe("editFlight", () => {
  it("edits one leg of a multi-leg flight picked by route", async () => {
    const fake = makeFakeContext(fixture());
    const result = await editFlight(fake.ctx, {
      trip_key: "trip",
      flight: "XY123 SEA-BOS",
      depart_time: "12:05",
      arrive_time: "15:40",
    });
    expect(result.isError).toBeUndefined();
    expect(fake.submittedOps[0]).toEqual([
      { p: ["itinerary", "sections", 0, "blocks", 1, "depart", "time"], oi: "12:05", od: "08:10" },
      { p: ["itinerary", "sections", 0, "blocks", 1, "arrive", "time"], oi: "15:40", od: "11:20" },
    ]);
    const legs = fake.currentTrip().itinerary.sections[0]!.blocks as FlightBlock[];
    expect(legs[0]!.depart?.time).toBe("08:10");
    expect(legs[1]!.depart?.time).toBe("12:05");
  });

  it.each([{ arrive_date: "2029-05-21" }, { arrive_date: "2030-05-20", arrive_time: "06:09" }])(
    "rejects an impossible local reversal on a partial edit: %o",
    async (arrival) => {
      const fake = makeFakeContext(fixture());
      const result = await editFlight(fake.ctx, {
        trip_key: "trip",
        flight: "XY123 SEA-BOS",
        allow_local_time_reversal: true,
        ...arrival,
      });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("more than 26 hours");
      expect(fake.submittedOps).toHaveLength(0);
    },
  );

  it.each(["08:10:00", "unknown", undefined])(
    "still enforces the date bound with a stored departure clock of %s",
    async (time) => {
      const trip = fixture();
      const leg = trip.itinerary.sections[0]!.blocks[1] as FlightBlock;
      leg.depart!.time = time;
      const fake = makeFakeContext(trip);
      const result = await editFlight(fake.ctx, {
        trip_key: "trip",
        flight: "XY123 SEA-BOS",
        arrive_date: "2029-05-21",
        allow_local_time_reversal: true,
      });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("more than 26 hours");
      expect(fake.submittedOps).toHaveLength(0);
    },
  );

  it("checks a partial edit against the stored departure", async () => {
    const fake = makeFakeContext(fixture());
    const edit = { trip_key: "trip", flight: "XY123 SEA-BOS", arrive_time: "07:00" };
    const refused = await editFlight(fake.ctx, edit);
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("allow_local_time_reversal: true");
    expect(fake.submittedOps).toHaveLength(0);
    expect(
      (await editFlight(fake.ctx, { ...edit, allow_local_time_reversal: true })).isError,
    ).toBeUndefined();
    expect(fake.currentTrip().itinerary.sections[0]!.blocks[1]).toMatchObject({
      arrive: { date: "2030-05-21", time: "07:00" },
    });
  });

  it("lists both legs instead of guessing when the route is missing", async () => {
    const fake = makeFakeContext(fixture());
    const result = await editFlight(fake.ctx, {
      trip_key: "trip",
      flight: "XY123",
      depart_time: "12:05",
    });
    expect(text(result)).toContain("DEN → SEA");
    expect(text(result)).toContain("SEA → BOS");
    expect(fake.submittedOps).toHaveLength(0);
  });
});

describe("getBlockJson", () => {
  it("does not expose raw IDs", async () => {
    const trip = fixture([flight(123456789, "ORD", "DEN", 456)]);
    const depart = (trip.itinerary.sections[0]!.blocks[0] as FlightBlock).depart!;
    depart.airport!.googlePlace = airportPlace("ORD", "Chicago", "ChIJexamplePlaceId0001");
    const fake = makeFakeContext(trip);
    const result = await getBlockJson(fake.ctx, { trip_key: "trip", ref: "the flight" });
    expect(result.isError).toBeUndefined();
    expect(text(result)).not.toContain("123456789");
    expect(text(result)).not.toContain("ChIJ");
    expect(text(result)).toContain('"iata": "ORD"');
  });
});

describe("full flight edits", () => {
  const args = { trip_key: "trip", flight: "XY123 DEN-SEA" };
  it("replaces booking data and the airport pin without losing unrelated metadata", async () => {
    const trip = fixture();
    const old = trip.itinerary.sections[0]!.blocks[0]! as FlightBlock;
    Object.assign(old, {
      extra: "keep",
      attachments: [{ x: 1 }],
      text: { ops: [{ insert: "Old\n" }] },
    });
    Object.assign(old.flightInfo!.airline!, { icao: "OLD", custom: 1 });
    Object.assign(old.depart!.airport!, { other: "retain" });
    const fake = makeFakeContext(trip, {
      predictions: {
        "Chicago airport": [{ description: "Chicago", place_id: "ord", types: ["airport"] }],
      },
      places: { ord: airportPlace("O'Hare", "Chicago", "ord") },
    });
    const result = await editFlight(fake.ctx, {
      ...args,
      new_flight: "ab 456",
      airline_name: "Sample",
      from_airport: "ORD",
      from_airport_search: "Chicago airport",
      confirmation_number: "NEW",
      traveler_names: ["Alex"],
      notes: "**New** note",
      depart_time: "08:00",
    });
    expect(result.isError).toBeFalsy();
    const saved = fake.currentTrip().itinerary.sections[0]!.blocks[0] as FlightBlock;
    expect(saved).toMatchObject({
      id: old.id,
      extra: "keep",
      attachments: old.attachments,
      flightInfo: {
        number: 456,
        airline: { iata: "AB", name: "Sample", localizedName: "Sample", custom: 1 },
      },
      depart: {
        time: "08:00",
        airport: { iata: "ORD", googlePlace: { place_id: "ord" }, other: "retain" },
      },
      arrive: old.arrive,
      confirmationNumber: "NEW",
      travelerNames: ["Alex"],
    });
    expect(saved.flightInfo!.airline).not.toHaveProperty("icao");
    expect(saved.text!.ops![0]).toMatchObject({ insert: "New", attributes: { bold: true } });
    expect(fake.submittedOps).toHaveLength(1);
    expect(fake.queries).toEqual(["Chicago airport"]);
  });
  it("clears traveler names, notes and confirmation without airport lookups", async () => {
    const trip = fixture();
    Object.assign(trip.itinerary.sections[0]!.blocks[0]!, {
      confirmationNumber: "Old",
      travelerNames: ["Alex"],
      text: { ops: [{ insert: "Note\n" }] },
    });
    const fake = makeFakeContext(trip);
    expect(
      (
        await editFlight(fake.ctx, {
          ...args,
          confirmation_number: "",
          notes: "",
          traveler_names: [],
        })
      ).isError,
    ).toBeFalsy();
    expect(fake.queries).toEqual([]);
    expect(fake.currentTrip().itinerary.sections[0]!.blocks[0]).toMatchObject({
      confirmationNumber: "",
      travelerNames: [],
      text: { ops: [{ insert: "\n" }] },
    });
  });
  it("refuses to replace embedded flight note content", async () => {
    const trip = fixture();
    Object.assign(trip.itinerary.sections[0]!.blocks[0]!, {
      text: { ops: [{ insert: { image: "example" } }] },
    });
    const fake = makeFakeContext(trip);
    const result = await editFlight(fake.ctx, { ...args, notes: "Change", arrive_time: "20:00" });
    expect(text(result)).toContain("embedded content");
    expect(fake.submittedOps).toHaveLength(0);
  });
  it("does not pin a hotel when an airport lookup fails", async () => {
    const fake = makeFakeContext(fixture(), {
      predictions: {
        "ORD airport": [{ description: "Airport hotel", place_id: "hotel", types: ["lodging"] }],
      },
    });
    const result = await editFlight(fake.ctx, { ...args, from_airport: "ORD" });
    expect(text(result)).toContain("No airport found");
    expect(fake.submittedOps).toHaveLength(0);
  });
  it.each(["lodging", "airport"])(
    "rejects invalid airport details or a reused pin (%s)",
    async (type) => {
      const trip = fixture();
      const leg = trip.itinerary.sections[0]!.blocks[0]! as FlightBlock;
      leg.depart!.airport!.googlePlace = airportPlace("Denver", "Denver", "den");
      const id = type === "airport" ? "den" : "hotel";
      const fake = makeFakeContext(trip, {
        predictions: { "ORD airport": [{ description: "Denver", place_id: id }] },
        places: { [id]: { ...airportPlace("Denver", "Denver", id), types: [type] } },
      });
      const result = await editFlight(fake.ctx, { ...args, to_airport: "ORD" });
      expect(text(result)).toMatch(/not an airport|different departure/);
      expect(fake.submittedOps).toHaveLength(0);
    },
  );
  it("normalizes imported flight numbers and airport codes for duplicate detection", async () => {
    const other = flight(2, "den", "BOS", 45) as FlightBlock;
    Object.assign(other.flightInfo!, { number: "0045" });
    const fake = makeFakeContext(fixture([flight(1, "DEN", "SEA"), other]));
    expect(text(await editFlight(fake.ctx, { ...args, new_flight: "XY45" }))).toContain(
      "already in the trip",
    );
    expect(fake.submittedOps).toHaveLength(0);
  });
  it("does not switch to the opposite flight direction", () => {
    const trip = fixture([flight(1, "DEN", "SEA")]);
    expect(resolveFlightRef(trip, "XY123 from SEA").kind).toBe("none");
    expect(resolveFlightRef(trip, "XY123 SEA-DEN").kind).toBe("none");
  });
  it("distinguishes reversed routes and rejects duplicate legs", async () => {
    const fake = makeFakeContext(
      fixture([flight(1, "DEN", "SEA"), flight(2, "SEA", "DEN"), flight(3, "DEN", "BOS", 456)]),
    );
    expect((await editFlight(fake.ctx, { ...args, new_flight: "XY456" })).isError).toBe(true);
    expect(fake.submittedOps).toHaveLength(0);
    expect(
      (await editFlight(fake.ctx, { ...args, confirmation_number: "Test" })).isError,
    ).toBeFalsy();
    const legs = fake.currentTrip().itinerary.sections[0]!.blocks;
    expect(legs[0]).toMatchObject({ confirmationNumber: "Test" });
    expect(legs[1]).not.toHaveProperty("confirmationNumber");
  });
  it.each([
    {},
    { new_flight: "ZZ23" },
    { new_flight: "XYZ123" },
    { arrive_date: "2030-02-30" },
    { from_airport_search: "London" },
    { to_airport: "ZZZ" },
    { airline_name: " " },
    { traveler_names: [""] },
  ])("rejects incomplete or invalid flight edit %j", async (change) => {
    const fake = makeFakeContext(fixture());
    expect((await editFlight(fake.ctx, { ...args, ...change })).isError).toBe(true);
    expect(fake.submittedOps).toHaveLength(0);
  });
});

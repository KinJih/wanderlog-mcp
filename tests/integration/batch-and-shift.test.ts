import { expect, it } from "vitest";
import { createContext } from "../../src/context.ts";
import { addHotel } from "../../src/tools/add-hotel.ts";
import { addFlight } from "../../src/tools/flights.ts";
import { addTransit } from "../../src/tools/add-transit.ts";
import { addCarRental } from "../../src/tools/add-car-rental.ts";
import { batchAddPlaces } from "../../src/tools/batch-add-places.ts";
import { shiftTripDates } from "../../src/tools/shift-trip-dates.ts";
import {
  isPlaceBlock,
  isRentalCarBlock,
  isTransitBlock,
  type FlightBlock,
  type TripPlan,
} from "../../src/types.ts";

const startDate = "2095-12-31",
  endDate = "2096-01-02";
const days = (t: TripPlan) => t.itinerary.sections.filter((s) => s.mode === "dayPlan");
function state({ startDate, endDate, itinerary }: TripPlan) {
  return structuredClone({ startDate, endDate, itinerary });
}

it("round-trips a place batch and dated reservations on a disposable private trip", async () => {
  const ctx = createContext();
  const title = "WANDERDOG_TEST_BATCH3_" + crypto.randomUUID();
  let created: string | undefined;
  try {
    ctx.userId = (await ctx.rest.getUser()).id;
    const [geo] = await ctx.rest.geoAutocomplete("Taipei");
    const trip = await ctx.rest.createTrip({
      title,
      privacy: "private",
      geoIds: [geo!.id],
      startDate,
      endDate,
    });
    expect(trip.title).toBe(title);
    const trip_key = (created = trip.key);
    async function read() {
      const remote = await ctx.rest.getTrip(trip_key);
      expect(remote.title).toBe(title);
      expect(state(remote)).toEqual(state((await ctx.tripCache.getEntry(trip_key)).snapshot));
      return remote;
    }
    const initial = await read();
    const places = await Promise.all(
      ["Taipei 101", "Chiang Kai-shek Memorial Hall"].map(async (input, i) => {
        const [match] = await ctx.rest.searchPlacesAutocomplete({
          input,
          sessionToken: crypto.randomUUID(),
          location: { latitude: 25.04, longitude: 121.54 },
          radius: 15000,
        });
        return {
          place_id: match!.place_id,
          day: i ? "day 1" : startDate,
          start_time: i ? "23:45" : "09:00",
          end_time: i ? "00:15" : "10:15",
          overnight: !!i,
          note: "Batch test " + i,
        };
      }),
    );
    expect(places[0]!.place_id).not.toBe(places[1]!.place_id);
    expect((await batchAddPlaces(ctx, { trip_key, places })).content[0]!.text).toContain("Preview");
    expect(
      (
        await batchAddPlaces(ctx, {
          trip_key,
          places: [places[0]!, { ...places[1]!, start_time: "25:00" }],
          preview: false,
        })
      ).isError,
    ).toBe(true);
    expect(state(await read())).toEqual(state(initial));
    expect((await batchAddPlaces(ctx, { trip_key, places, preview: false })).isError).not.toBe(
      true,
    );
    const added = await read();
    const visits = days(added)[0]!.blocks.filter(isPlaceBlock);
    expect(visits).toHaveLength(2);
    for (const [i, p] of places.entries()) {
      expect(visits[i]).toMatchObject({
        place: { place_id: p.place_id },
        startTime: p.start_time,
        endTime: p.end_time,
        text: { ops: [{ insert: p.note + "\n" }] },
      });
    }
    console.info("Batch read-back passed");
    const leg = {
      trip_key,
      depart_date: startDate,
      depart_time: "22:10",
      arrive_date: endDate,
      arrive_time: "01:15",
      notes: "Test only",
    };
    expect(
      (
        await addHotel(ctx, {
          trip_key,
          hotel: "Grand Hyatt Taipei",
          check_in: startDate,
          check_out: endDate,
        })
      ).isError,
      "hotel",
    ).not.toBe(true);
    expect(
      (
        await addFlight(ctx, {
          ...leg,
          flight: "BR108",
          airline_name: "EVA Air",
          from_airport: "TPE",
          to_airport: "NRT",
          from_airport_search: "Taiwan Taoyuan International Airport",
          to_airport_search: "Narita International Airport",
        })
      ).isError,
      "flight",
    ).not.toBe(true);
    for (const type of ["train", "bus", "ferry"] as const) {
      expect(
        (
          await addTransit(ctx, {
            ...leg,
            type,
            carrier: "Test",
            from: "Taipei Main Station",
            to: "Taichung Station",
          })
        ).isError,
        type,
      ).not.toBe(true);
    }
    expect(
      (
        await addCarRental(ctx, {
          trip_key,
          pickup_location: "Taipei Main Station",
          pickup_date: startDate,
          pickup_time: "12:00",
          dropoff_location: "Taichung Station",
          dropoff_date: endDate,
          dropoff_time: "13:00",
        })
      ).isError,
      "car",
    ).not.toBe(true);
    const original = await read();
    console.info("Booking read-back passed");
    const preview = await shiftTripDates(ctx, { trip_key, days: 59 });
    expect(preview.content[0]!.text).toContain("2096-02-29");
    expect(state(await read())).toEqual(state(original));
    const expected = state(original);
    expected.startDate = "2096-02-28";
    expected.endDate = "2096-03-01";
    const kinds: string[] = [];
    for (const section of expected.itinerary.sections) {
      if (section.mode === "dayPlan")
        section.date = ["2096-02-28", "2096-02-29", "2096-03-01"][
          days(original).findIndex((s) => s.id === section.id)
        ]!;
      for (const b of section.blocks) {
        if (isPlaceBlock(b) && b.hotel) {
          kinds.push("hotel");
          b.hotel.checkIn = expected.startDate;
          b.hotel.checkOut = expected.endDate;
        } else if (isRentalCarBlock(b)) {
          kinds.push(b.type);
          b.pickUp!.date = expected.startDate;
          b.dropOff!.date = expected.endDate;
        } else if (isTransitBlock(b) || b.type === "flight") {
          kinds.push(b.type);
          const leg = b as FlightBlock;
          leg.depart!.date = expected.startDate;
          leg.arrive!.date = expected.endDate;
        }
      }
    }
    expect(kinds.sort()).toEqual(["bus", "ferry", "flight", "hotel", "rentalCar", "train"]);
    for (const [offset, target] of [
      [59, expected],
      [-59, state(original)],
    ] as const) {
      expect(
        (await shiftTripDates(ctx, { trip_key, days: offset, preview: false })).isError,
      ).not.toBe(true);
      ctx.tripCache.invalidate(trip_key);
      expect(state(await read())).toEqual(target);
      console.info("Verified date shift", offset);
    }
  } finally {
    ctx.pool.closeAll();
    if (created) {
      await ctx.rest.deleteTrip(created);
      expect((await ctx.rest.listTrips()).some((t) => t.key === created)).toBe(false);
      console.info("Confirmed disposable trip cleanup");
    }
  }
}, 300000);

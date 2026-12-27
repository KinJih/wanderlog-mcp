import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createContext, type AppContext } from "../../src/context.ts";
import { addNote } from "../../src/tools/add-note.ts";
import { addPlace } from "../../src/tools/add-place.ts";
import { addChecklist } from "../../src/tools/add-checklist.ts";
import { addExpense } from "../../src/tools/add-expense.ts";
import { addTransit } from "../../src/tools/add-transit.ts";
import { addCarRental } from "../../src/tools/add-car-rental.ts";
import { addHotel } from "../../src/tools/add-hotel.ts";
import { addFlight } from "../../src/tools/flights.ts";
import { copyDay, copyBlock } from "../../src/tools/copy-itinerary.ts";
import { copyTrip } from "../../src/tools/copy-trip.ts";
import { removeBooking } from "../../src/tools/remove-booking.ts";
import { isChecklistBlock, type TripPlan } from "../../src/types.ts";

describe("Copies and booking removal in disposable private trips", () => {
  let ctx: AppContext;
  let trip_key: string;
  const start = "2099-01-01",
    end = "2099-01-03";
  const days = (trip: TripPlan) => trip.itinerary.sections.filter((s) => s.mode === "dayPlan");
  const blocks = (trip: TripPlan) => trip.itinerary.sections.flatMap((s) => s.blocks);
  const read = () => ctx.rest.getTrip(trip_key);
  const title = () => `WANDERDOG_TEST_${Date.now()}`;
  const check = (result: { isError?: boolean; content: { text: string }[] }) => {
    expect(result.isError).toBeFalsy();
    return result.content[0]!.text;
  };
  beforeAll(async () => {
    ctx = createContext();
    ctx.userId = (await ctx.rest.getUser()).id;
    const geo = (await ctx.rest.geoAutocomplete("Lisbon"))[0]!;
    trip_key = (
      await ctx.rest.createTrip({
        geoIds: [geo.id],
        startDate: start,
        endDate: end,
        title: title(),
        privacy: "private",
      })
    ).key;
  }, 30000);
  beforeAll(async () => {
    check(
      await addTransit(ctx, {
        trip_key,
        type: "train",
        carrier: "Example Train",
        from: "Lisbon",
        to: "Porto",
        depart_date: start,
        depart_time: "09:00",
        arrive_date: start,
        arrive_time: "11:00",
      }),
    );
    check(
      await addExpense(ctx, {
        trip_key,
        category: "other",
        currency: "USD",
        amount: 1,
        description: "Example",
      }),
    );
  }, 40000);
  afterAll(async () => {
    ctx?.pool.closeAll();
    if (trip_key) await ctx.rest.deleteTrip(trip_key);
  }, 20000);
  it("copies a scheduled place, a rich note and a whole day with independent item IDs", async () => {
    const day = "day 1";
    check(
      await addPlace(ctx, {
        trip_key,
        day,
        place: "Castelo de São Jorge",
        start_time: "12:00",
        end_time: "13:30",
      }),
    );
    check(await addNote(ctx, { trip_key, day, text: "Bring **tickets**" }));
    check(await addChecklist(ctx, { trip_key, day, title: "Packing", items: ["Water"] }));
    const original = days(await read())[0]!.blocks;
    check(
      await copyBlock(ctx, {
        trip_key,
        block: "note: Bring",
        source_day: day,
        target_day: "day 2",
      }),
    );
    check(
      await copyBlock(ctx, {
        trip_key,
        block: "Castelo",
        source_day: day,
        target_day: "day 2",
        position: 1,
      }),
    );
    check(await copyDay(ctx, { trip_key, source_day: day, target_day: "day 3" }));
    const [first, second, third] = days(await read());
    expect(first!.blocks).toEqual(original);
    expect(second!.blocks).toMatchObject([
      { type: "place", startTime: "12:00", endTime: "13:30" },
      { type: "note", text: "text" in original[1]! ? original[1]!.text : undefined },
    ]);
    expect(third!.blocks.map((b) => b.type)).toEqual(original.map((b) => b.type));
    expect(new Set([first!, second!, third!].flatMap((s) => s.blocks.map((b) => b.id))).size).toBe(
      8,
    );
    expect(third!.blocks.find(isChecklistBlock)!.items[0]!.id).not.toBe(
      original.find(isChecklistBlock)!.items[0]!.id,
    );
  }, 60000);
  it("copies a trip including a booking and budget, renaming the copy only", async () => {
    const source = await read();
    const name = title();
    const request = vi.spyOn(ctx.rest, "copyTrip");
    const cleanupCopy = async () => {
      const response = request.mock.settledResults[0];
      request.mockRestore();
      if (response?.type === "fulfilled") {
        const { key, id } = response.value;
        const verify = () => ctx.rest.getTrip(key);
        const saved = await verify().catch(verify);
        if (
          key === trip_key ||
          saved.key !== key ||
          saved.id !== id ||
          id === source.id ||
          saved.userId !== ctx.userId ||
          !(saved.title === name || saved.title.includes(source.title))
        )
          throw new Error("Copy identity mismatch.");
        ctx.tripCache.invalidate(key);
        await ctx.rest.deleteTrip(key);
      }
    };
    try {
      const result = await copyTrip(ctx, { trip_key, title: name });
      const key = request.mock.settledResults[0];
      if (key?.type !== "fulfilled")
        throw new Error(
          "No confirmed copy. " +
            (result.content[0]!.text.match(/\([a-z_]+\)/)?.[0] ?? "Check the trip list."),
        );
      check(result);
      expect(result.content[0]!.text.includes("Key: " + key.value.key)).toBe(true);
      const saved = await ctx.rest.getTrip(key.value.key);
      expect(saved.privacy).toBe("private");
      expect(saved.title).toBe(name);
      expect(blocks(saved).map((b) => b.type)).toEqual(blocks(source).map((b) => b.type));
      expect(saved.itinerary.budget?.expenses).toHaveLength(1);
      expect((await read()).title).toBe(source.title);
    } finally {
      await cleanupCopy();
    }
  }, 60000);
  it("removes only the selected booking of each kind and preserves the budget", async () => {
    check(
      await addHotel(ctx, {
        trip_key,
        hotel: "Pestana Palace Lisboa",
        check_in: start,
        check_out: end,
      }),
    );
    check(
      await addCarRental(ctx, {
        trip_key,
        pickup_location: "Lisbon Airport",
        pickup_date: start,
        pickup_time: "10:00",
        dropoff_location: "Lisbon Airport",
        dropoff_date: end,
        dropoff_time: "10:00",
      }),
    );
    check(
      await addFlight(ctx, {
        trip_key,
        flight: "XY123",
        airline_name: "Example",
        from_airport: "LIS",
        to_airport: "MAD",
        depart_date: end,
        arrive_date: end,
        depart_time: "12:00",
        arrive_time: "14:00",
      }),
    );
    for (const [kind, section] of [
      ["hotel", "hotels"],
      ["transit", "transit"],
      ["rental_car", "rentalCars"],
      ["flight", "flights"],
    ] as const) {
      const before = await read();
      const id = before.itinerary.sections.find((s) => s.type === section)!.blocks[0]!.id;
      check(
        await removeBooking(ctx, {
          trip_key,
          kind,
          booking: kind === "flight" ? "XY123 LIS-MAD" : "#1",
        }),
      );
      const saved = await read();
      expect(blocks(saved)).toEqual(blocks(before).filter((b) => b.id !== id));
      expect(saved.itinerary.budget).toEqual(before.itinerary.budget);
    }
  }, 90000);
});

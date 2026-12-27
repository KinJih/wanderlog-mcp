import { afterEach, describe, expect, it, vi } from "vitest";
import { RestClient } from "../../src/transport/rest.ts";
import { copyDay, copyBlock } from "../../src/tools/copy-itinerary.ts";
import { copyTrip } from "../../src/tools/copy-trip.ts";
import { removeBooking } from "../../src/tools/remove-booking.ts";
import { bookingTrip, mockBookingContext, place } from "./helpers/booking-fixtures.ts";
import type { ChecklistBlock, TripPlan } from "../../src/types.ts";

const trip_key = "example";
const museum = {
  type: "place" as const,
  id: 12,
  place: place("Museum"),
  startTime: "10:00",
  endTime: "11:00",
  custom: { keep: true },
};
const note = {
  type: "note" as const,
  id: 13,
  text: { ops: [{ insert: "Bring tickets", attributes: { bold: true } }] },
  attachments: [{ key: "photo" }],
};
const checklist: ChecklistBlock = {
  type: "checklist",
  id: 14,
  items: [{ id: 15, checked: true, text: { ops: [{ insert: "Water" }] } }],
};
function fixture() {
  const trip = bookingTrip(
    { type: "normal", blocks: [museum, note, checklist] },
    { type: "normal", blocks: [{ ...note, id: 20 }] },
    { type: "normal", blocks: [] },
  );
  const [a, b, list] = trip.itinerary.sections;
  Object.assign(a!, { mode: "dayPlan", date: null });
  Object.assign(b!, { mode: "dayPlan", date: "2030-01-01" });
  Object.assign(list!, { heading: "Places to visit" });
  return trip;
}
const day = { trip_key, source_day: "day 1", target_day: "day 2" };
describe("copy itinerary blocks", () => {
  it("inserts the entire day atomically and preserves existing content and unknown fields", async () => {
    const trip = fixture();
    const { ctx, entry, submit } = mockBookingContext(trip);
    expect((await copyDay(ctx, { ...day, position: 1 })).isError).toBeFalsy();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]![0]).toHaveLength(3);
    const [a, b] = entry.snapshot.itinerary.sections;
    expect(a).toEqual(trip.itinerary.sections[0]);
    expect(b!.blocks[3]).toEqual(trip.itinerary.sections[1]!.blocks[0]);
    expect(b!.blocks[0]).toEqual({ ...museum, id: expect.any(Number) });
    expect(b!.blocks[1]).toEqual({ ...note, id: expect.any(Number) });
    const copy = b!.blocks[2] as ChecklistBlock;
    expect(copy.items[0]!.checked).toBe(true);
    expect(
      new Set([...a!.blocks, ...b!.blocks].map((b) => b.id).concat(15, copy.items[0]!.id)).size,
    ).toBe(9);
  });
  it("copies a note into a list only when its source is unambiguous", async () => {
    const { ctx, entry, submit } = mockBookingContext(fixture());
    const args = { trip_key, target_section: "Places to visit", block: "note: tickets" };
    expect((await copyBlock(ctx, args)).isError).toBe(true);
    expect(submit).not.toHaveBeenCalled();
    expect((await copyBlock(ctx, { ...args, source_day: "1" })).isError).toBeFalsy();
    expect(entry.snapshot.itinerary.sections[2]!.blocks[0]).toEqual({
      ...note,
      id: expect.any(Number),
    });
  });
  it.each([{ position: 0 }, { position: 3 }, { source_day: "day 2" }, { source_day: "day 5" }])(
    "rejects invalid day or placement %j",
    async (change) => {
      const { ctx, submit } = mockBookingContext(fixture());
      expect((await copyDay(ctx, { ...day, ...change })).isError).toBe(true);
      expect(submit).not.toHaveBeenCalled();
    },
  );
  it.each(["flight", "rentalCar", "unknown"])(
    "refuses partial day copies containing %s",
    async (type) => {
      const trip = fixture();
      trip.itinerary.sections[0]!.blocks.push({ id: 25, type });
      const { ctx, submit } = mockBookingContext(trip);
      expect((await copyDay(ctx, day)).isError).toBe(true);
      expect(submit).not.toHaveBeenCalled();
    },
  );
  it.each([
    {},
    { target_day: "day 2", target_section: "Places to visit" },
    { target_day: "day 2", block: "the hotel" },
  ])("rejects an invalid copy target or source %j", async (change) => {
    const { ctx, submit } = mockBookingContext(fixture());
    expect((await copyBlock(ctx, { trip_key, block: "Museum", ...change })).isError).toBe(true);
    expect(submit).not.toHaveBeenCalled();
  });
  it("resolves an ordinal within the specified day", async () => {
    const trip = fixture();
    trip.itinerary.sections[1]!.blocks.push(
      { ...museum, id: 100 },
      { ...museum, id: 101, startTime: "17:00" },
    );
    const { ctx, entry } = mockBookingContext(trip);
    expect(
      (
        await copyBlock(ctx, {
          trip_key,
          block: "2nd Museum",
          source_day: "day 2",
          target_day: "day 1",
        })
      ).isError,
    ).toBeFalsy();
    expect(entry.snapshot.itinerary.sections[0]!.blocks.at(-1)).toMatchObject({
      startTime: "17:00",
    });
  });
  it("only resolves emoji list names exactly", async () => {
    const trip = fixture();
    trip.itinerary.sections[2]!.heading = "🎨";
    const { ctx, submit } = mockBookingContext(trip);
    const args = { trip_key, block: "Museum", target_section: "🍽️" };
    expect((await copyBlock(ctx, args)).isError).toBe(true);
    expect(submit).not.toHaveBeenCalled();
    expect((await copyBlock(ctx, { ...args, target_section: "🎨" })).isError).toBeFalsy();
  });
  it("does not copy notes from a booking section via a role", async () => {
    const trip = fixture();
    trip.itinerary.sections.push({
      ...trip.itinerary.sections[2]!,
      id: 11,
      type: "flights",
      blocks: [{ ...note, id: 333 }],
    });
    const { ctx, submit } = mockBookingContext(trip);
    expect(
      (await copyBlock(ctx, { trip_key, block: "the flight", target_day: "day 1" })).isError,
    ).toBe(true);
    expect(submit).not.toHaveBeenCalled();
  });
  it("detects a concurrently rescheduled target day", async () => {
    const { ctx, refreshAfterSubmit } = mockBookingContext(fixture());
    refreshAfterSubmit((t) => {
      t.itinerary.sections[1]!.date = "2030-01-02";
    });
    expect((await copyDay(ctx, { ...day, target_day: "2030-01-01" })).isError).toBe(true);
  });
  it("avoids IDs still linked from expenses", async () => {
    const trip = fixture();
    Object.assign(trip.itinerary, { budget: { expenses: [{ blockId: 750000000 }] } });
    const { ctx, entry } = mockBookingContext(trip);
    const rng = vi.spyOn(Math, "random").mockReturnValueOnce(0.75).mockReturnValueOnce(0.5);
    try {
      expect(
        (await copyBlock(ctx, { trip_key, block: "Museum", target_day: "day 2" })).isError,
      ).toBeFalsy();
      expect(entry.snapshot.itinerary.sections[1]!.blocks.at(-1)?.id).not.toBe(750000000);
    } finally {
      rng.mockRestore();
    }
  });
  it("detects conflicting insertions on readback", async () => {
    const { ctx, refreshAfterSubmit } = mockBookingContext(fixture());
    refreshAfterSubmit((t) => {
      t.itinerary.sections[1]!.blocks.reverse();
    });
    expect((await copyDay(ctx, day)).isError).toBe(true);
  });
});

function bookings() {
  const leg = (id: number, from: string, to: string) => ({
    id,
    type: "flight",
    flightInfo: { airline: { iata: "XY" }, number: 12 },
    depart: { airport: { iata: from } },
    arrive: { airport: { iata: to } },
  });
  return bookingTrip(
    { type: "normal", blocks: [museum] },
    { type: "hotels", blocks: [{ ...museum, id: 30 }] },
    {
      type: "transit",
      blocks: [
        {
          type: "train",
          id: 31,
          carrier: "X",
          depart: { place: place("North") },
          arrive: { place: place("South") },
        },
      ],
    },
    {
      type: "rentalCars",
      blocks: [
        {
          type: "rentalCar",
          id: 32,
          pickUp: { place: place("Airport") },
          dropOff: { place: place("City") },
        },
      ],
    },
    { type: "flights", blocks: [leg(33, "LIS", "MAD"), leg(34, "MAD", "LIS")] },
  );
}
describe("remove booking", () => {
  it.each([
    ["hotel", "Museum", 30],
    ["transit", "North -> South", 31],
    ["rental_car", "#1", 32],
    ["flight", "XY12 LIS-MAD", 33],
    ["flight", "#2", 34],
  ] as const)("deletes only the intended %s %s", async (kind, booking, id) => {
    const trip = bookings();
    Object.assign(trip.itinerary, { budget: { expenses: [{ id: 201, blockId: id }] } });
    const { ctx, entry, submit } = mockBookingContext(trip);
    expect((await removeBooking(ctx, { trip_key, kind, booking })).isError).toBeFalsy();
    const all = (t: TripPlan) => t.itinerary.sections.flatMap((s) => s.blocks);
    expect(all(entry.snapshot)).toEqual(all(trip).filter((b) => b.id !== id));
    expect(entry.snapshot.itinerary.budget).toEqual(trip.itinerary.budget);
    expect(submit).toHaveBeenCalledTimes(1);
  });
  it.each(["XY12", "XY12 DEN-MAD", "XY12 bad route", "#3", "Museum"])(
    "refuses an ambiguous, missing or non-flight target %s",
    async (booking) => {
      const { ctx, submit } = mockBookingContext(bookings());
      expect((await removeBooking(ctx, { trip_key, kind: "flight", booking })).isError).toBe(true);
      expect(submit).not.toHaveBeenCalled();
    },
  );
  it("does not expose raw IDs for ambiguous hotels", async () => {
    const trip = bookings();
    trip.itinerary.sections[1]!.blocks.push({ ...museum, id: 444444444 });
    const { ctx, submit } = mockBookingContext(trip);
    const result = await removeBooking(ctx, { trip_key, kind: "hotel", booking: "Museum" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).not.toContain("444444444");
    expect(submit).not.toHaveBeenCalled();
  });
  it("does not delete another booking when queued indexes shift", async () => {
    const { ctx, submit, entry } = mockBookingContext(bookings());
    const args = { trip_key, kind: "flight" as const, booking: "#1" };
    const results = await Promise.all([removeBooking(ctx, args), removeBooking(ctx, args)]);
    expect(results.map((r) => !!r.isError)).toEqual([false, true]);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(entry.snapshot.itinerary.sections.at(-1)!.blocks[0]?.id).toBe(34);
  });
  it.each(["1", "id:30"])("requires explicit #N instead of %s", async (booking) => {
    const { ctx, submit } = mockBookingContext(bookings());
    expect((await removeBooking(ctx, { trip_key, kind: "hotel", booking })).isError).toBe(true);
    expect(submit).not.toHaveBeenCalled();
  });
  it("refuses duplicate block IDs", async () => {
    const trip = bookings();
    trip.itinerary.sections[0]!.blocks.push({ id: 30, type: "unknown" });
    const { ctx, submit } = mockBookingContext(trip);
    expect((await removeBooking(ctx, { trip_key, kind: "hotel", booking: "#1" })).isError).toBe(
      true,
    );
    expect(submit).not.toHaveBeenCalled();
  });
  it("rejects a deletion that cannot be verified", async () => {
    const { ctx, refreshAfterSubmit } = mockBookingContext(bookings());
    refreshAfterSubmit((t) => {
      t.itinerary.sections[0]!.blocks.push({ id: 31, type: "unknown" });
    });
    expect((await removeBooking(ctx, { trip_key, kind: "transit", booking: "#1" })).isError).toBe(
      true,
    );
  });
});
describe("copy trip", () => {
  afterEach(() => vi.unstubAllGlobals());
  const source = { ...fixture(), key: trip_key, id: 1, title: "Source" };
  const target = { ...source, key: "copy", id: 2, userId: 1, title: "Copy" };
  function context(saved = target) {
    const fake = mockBookingContext(saved);
    const request = vi.fn(async () => saved);
    Object.assign(fake.ctx.rest, {
      getTrip: vi.fn().mockResolvedValueOnce(source).mockResolvedValue(saved),
      copyTrip: request,
    });
    return { ...fake, request };
  }
  it.each(["", "   ", "a".repeat(201)])("validates titles before making copies", async (title) => {
    const { ctx, request } = context();
    expect((await copyTrip(ctx, { trip_key, title })).isError).toBe(true);
    expect(request).not.toHaveBeenCalled();
  });
  it("only renames a distinct owned trip", async () => {
    const { ctx, entry, cache } = context();
    expect((await copyTrip(ctx, { trip_key, title: "New title" })).isError).toBeFalsy();
    expect(cache.getEntry).toHaveBeenCalledWith("copy");
    expect(entry.snapshot.title).toBe("New title");
  });
  it.each([{ id: 1 }, { key: trip_key }, { userId: 9 }])(
    "refuses to rename a mismatched copy %j",
    async (change) => {
      const { ctx, submit } = context({ ...target, ...change });
      expect((await copyTrip(ctx, { trip_key, title: "New title" })).isError).toBe(true);
      expect(submit).not.toHaveBeenCalled();
    },
  );
  it("returns the copy key even if the rename fails", async () => {
    const { ctx, submit, request } = context();
    submit.mockRejectedValueOnce(new Error("failed"));
    const result = await copyTrip(ctx, { trip_key, title: "New title" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("Key: copy");
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("does not retry an uncertain POST", async () => {
    const { ctx, request } = context();
    request.mockRejectedValueOnce(new Error("socket"));
    expect((await copyTrip(ctx, { trip_key })).content[0]!.text).toContain("before retrying");
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("rejects negative read and delete envelopes", async () => {
    const fetch = vi
      .fn()
      .mockImplementation(async () => Response.json({ success: false, tripPlan: source }));
    vi.stubGlobal("fetch", fetch);
    const rest = new RestClient({
      baseUrl: "https://wanderlog.test",
      wsBaseUrl: "wss://wanderlog.test",
      userAgent: "test",
      cookieHeader: "",
    });
    const { ctx, submit } = context();
    Object.assign(ctx, { rest });
    expect((await copyTrip(ctx, { trip_key, title: "Copy" })).isError).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
    await expect(rest.deleteTrip(trip_key)).rejects.toThrow("deletion failed");
  });
  it("requires a successful API envelope and distinct key", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const rest = new RestClient({
      baseUrl: "https://wanderlog.test",
      wsBaseUrl: "wss://wanderlog.test",
      userAgent: "test",
      cookieHeader: "",
    });
    for (const response of [
      { success: false, data: target },
      { success: true, data: source },
      ...[42, [], " ", "key/other"].map((key) => ({ success: true, data: { ...target, key } })),
      { success: true },
    ]) {
      fetch.mockResolvedValueOnce(Response.json(response));
      await expect(rest.copyTrip(trip_key)).rejects.toThrow("confirm a separate copy");
    }
    fetch.mockResolvedValueOnce(Response.json({ success: true, data: target }));
    expect(await rest.copyTrip("a/b")).toEqual(target);
    expect(fetch).toHaveBeenLastCalledWith(
      "https://wanderlog.test/api/tripPlans/copy/a%2Fb",
      expect.objectContaining({ method: "POST", body: "{}" }),
    );
  });
});

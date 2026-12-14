// Adapted from shaikhspeare/wanderlog-mcp PR #94 (Drakodelic, MIT)
import { describe, expect, it } from "vitest";
import { checkConflicts } from "../../src/tools/check-conflicts.ts";
import type { Block, PlaceBlock, TransitBlock, Section } from "../../src/types.ts";
import { bookingTrip, mockBookingContext, place } from "./helpers/booking-fixtures.ts";

const first = "2025-11-13";
const second = "2025-11-14";
const day = (date: string, ...blocks: Block[]): Section => ({
  id: Number(date.slice(-2)),
  type: "normal",
  mode: "dayPlan",
  heading: date,
  date,
  blocks,
});
const stop = (name: string, startTime?: string, endTime?: string): PlaceBlock => ({
  type: "place",
  id: name.charCodeAt(0),
  place: place(name),
  startTime,
  endTime,
});
const train: TransitBlock = {
  id: 1,
  type: "train",
  carrier: "Express",
  depart: { date: first, time: "09:00" },
  arrive: { date: first, time: "10:00" },
};

async function run(sections: Parameters<typeof bookingTrip>, filter?: string) {
  const trip = bookingTrip(...sections);
  const { ctx, cache, entry, submit } = mockBookingContext(trip);
  const before = structuredClone(entry.snapshot);
  const result = await checkConflicts(ctx, { trip_key: trip.key, day: filter });
  expect(result.isError).toBeFalsy();
  expect(cache.read).toHaveBeenCalledWith(trip.key);
  expect(cache.getEntry).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  expect(entry.snapshot).toStrictEqual(before);
  return result.content[0]!.text;
}

describe("wanderlog_check_conflicts", () => {
  it("reports each nested pair once without changing the snapshot or submitting", async () => {
    const text = await run([
      day(
        first,
        stop("Cafe", "10:00", "11:00"),
        stop("Tour", "09:00", "14:00"),
        stop("Lunch", "12:00", "13:00"),
      ),
    ]);
    expect(text).toContain("error time_overlap: Tour overlaps Cafe.");
    expect(text).toContain("Tour overlaps Lunch.");
    expect(text).toMatch(/Summary: 2 errors, 0 warnings, 0 info$/);
  });
  it("accepts touching visits, untimed stops and a train ending at the first visit", async () => {
    const text = await run([
      { type: "transit", blocks: [train] },
      day(
        first,
        stop("Walk", "2025-11-13T10:00:00Z", "11:00"),
        stop("Cafe", "11:00", "12:00"),
        stop("Park"),
      ),
    ]);
    expect(text).toContain("No conflicts found.");
    expect(text).toContain("Opening hours");
    expect(text).toMatch(/Summary: 0 errors, 0 warnings, 0 info$/);
  });
  it.each([
    [undefined, "10:00"],
    ["25:00", "11:00"],
    ["09:00", "09:60"],
    ["09:00", "09:00"],
  ])("rejects %s to %s", async (start, end) => {
    expect(await run([day(first, stop("Cafe", start, end))])).toContain("error invalid_time: Cafe");
  });
  it.each([undefined, "day 1", "Nov 14"])(
    "checks an overnight tail with filter %s",
    async (filter) => {
      const text = await run(
        [
          day(first, stop("Club", "22:00", "01:00")),
          day(second, stop("Taxi", "00:30"), stop("Hotel", "01:00", "02:00")),
        ],
        filter,
      );
      if (filter !== "Nov 14")
        expect(text).toContain("info overnight: Club possibly ends after midnight");
      expect(text).toMatch(/Club(?: on 2025-11-13)? overlaps Taxi/);
      expect(text).not.toMatch(/invalid_time|Hotel/);
    },
  );
  it.each(["day 2", second, "Nov 14"])("limits findings to %s", async (filter) => {
    const text = await run(
      [day(first, stop("Hidden", "25:00")), day(second, stop("Visible", "26:00"))],
      filter,
    );
    expect(text).toContain("Visible");
    expect(text).not.toContain("Hidden");
  });
  it("checks both endpoint dates against the day", async () => {
    const text = await run([
      day(second, train, {
        type: "flight",
        id: 2,
        flightInfo: { number: "XY42" },
        depart: { date: second },
        arrive: { date: "2025-11-15" },
      }),
    ]);
    expect(text).toContain("date_mismatch: train Express departure");
    expect(text).toContain("date_mismatch: flight XY42 arrival");
  });
  it("compares reservations in a separate section with visits", async () => {
    expect(
      await run(
        [{ type: "transit", blocks: [train] }, day(first, stop("Park", "09:15", "11:00"))],
        first,
      ),
    ).toContain("train Express overlaps Park");
  });
  it.each([
    [first, "warning"],
    ["2025-11-10", "error"],
  ])("checks a reversed leg arriving %s", async (date, severity) => {
    expect(
      await run([{ type: "transit", blocks: [{ ...train, arrive: { date, time: "08:00" } }] }]),
    ).toContain(severity + " arrival_before_departure");
  });
  it("respects an explicit local time reversal override", async () => {
    const flight = {
      type: "flight" as const,
      id: 2,
      depart: train.depart,
      arrive: { date: first, time: "08:00" },
      allow_local_time_reversal: true,
    };
    expect(await run([day(first, flight)])).toContain("No conflicts found.");
  });
  it.each([
    ["2025-11-12", second, "outside_trip"],
    [second, first, "invalid_stay"],
    [second, "2025-11-15", "outside_stay"],
  ])("checks stay %s to %s", async (checkIn, checkOut, kind) => {
    const hotel = {
      ...stop("Inn"),
      hotel: { checkIn, checkOut, travelerNames: [], confirmationNumber: null },
    };
    expect(
      await run([
        kind === "outside_stay" ? day(first, hotel) : { type: "hotels", blocks: [hotel] },
      ]),
    ).toContain(kind + ": Inn");
  });
  it("reports a day beyond the trip and counts untimed places", async () => {
    const text = await run([
      day("2025-11-16", ...Array.from({ length: 9 }, (_, i) => stop(String(i)))),
    ]);
    expect(text).toContain("outside_trip: Day 2025-11-16");
    expect(text).toContain("busy_day: 9 places");
  });
});

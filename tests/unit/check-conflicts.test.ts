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
    ["24:00", "10:00"],
    ["25:00", "11:00"],
    ["09:00", "09:60"],
    ["09:00", "09:00"],
  ])("rejects %s to %s", async (start, end) => {
    expect(await run([day(first, stop("Cafe", start, end))])).toContain("error invalid_time: Cafe");
  });
  it.each([
    [undefined, "10:00"],
    ["10:00", undefined],
  ])("treats %s to %s as a point", async (start, end) => {
    const text = await run([day(first, stop("Cafe", start, end), stop("Park", "10:00"))]);
    expect(text).toContain("Cafe overlaps Park");
    expect(text).not.toContain("invalid_time");
  });
  it.each([
    ["day 1", true],
    ["Nov 14", false],
  ] as const)("checks overnight travel on %s", async (filter, evening) => {
    const text = await run(
      [
        day(
          first,
          {
            ...train,
            depart: { date: first, time: "22:00" },
            arrive: { date: second, time: "01:00" },
          },
          stop("Evening", "23:00"),
        ),
        day(second, stop("Taxi", "00:30"), stop("Walk", "01:00")),
      ],
      filter,
    );
    expect(text).toMatch(/overlaps Taxi/);
    expect(text.includes("Evening")).toBe(evening);
    expect(text).not.toMatch(/date_mismatch|Walk/);
  });
  it("retains overnight tails and distinct legs without an arrival day section", async () => {
    const text = await run([
      day(first, stop("Club", "22:00", "01:00")),
      {
        type: "flights",
        blocks: [
          {
            type: "flight",
            id: 1,
            depart: { date: first, time: "23:00" },
            arrive: { date: second, time: "02:00" },
          },
          {
            ...train,
            depart: { date: second, time: "00:30" },
            arrive: { date: second, time: "03:00" },
          },
        ],
      },
    ]);
    expect(text).toContain("info overnight: Club");
    expect(text).toContain("flight #1 on 2025-11-13 overlaps train Express");
    expect(text).toMatch(/Summary: 3 errors, 0 warnings, 1 info$/);
  });
  it("attributes invalid arrival clocks to the local arrival date", async () => {
    const text = await run(
      [
        day(first, { ...train, arrive: { date: second + "T00:30:00+08:00", time: "9:5" } }),
        day(second),
      ],
      second,
    );
    expect(text).toContain("invalid_time: train Express has invalid arrival");
  });
  it.each([
    [first, "08:00", false, "warning arrival_before_departure"],
    ["2025-11-10", "08:00", true, "error arrival_before_departure"],
    [first, "09:00", false, "warning arrival_before_departure"],
    [first, "09:00", true, "No conflicts found"],
  ] as const)(
    "checks flight arrival %s %s with override %s",
    async (date, time, allow, expected) => {
      const flight = {
        type: "flight" as const,
        id: 2,
        depart: train.depart,
        arrive: { date, time },
        allow_local_time_reversal: allow,
      };
      expect(await run([{ type: "flights", blocks: [flight] }])).toContain(expected);
    },
  );
  it("checks partial reservations and misplaced departures despite malformed neighbors", async () => {
    const text = await run([
      { type: "transit" } as Section,
      day(second, null as unknown as Block, {} as Block, train),
      {
        type: "transit",
        blocks: [{ ...train, depart: undefined, arrive: { date: "2025-11-16" } }],
      },
    ]);
    expect(text).toContain("date_mismatch: train Express departure");
    expect(text).toContain("outside_trip: train Express arrival");
  });
  it.each([
    [first, "2025-11-15T10:00:00-11:00", "No conflicts found"],
    [first, first, "invalid_stay: hotel (unnamed)"],
    [second, first, "invalid_stay: hotel (unnamed)"],
    ["2025-02-30", second, "invalid_date"],
    ["2025-11-12", second, "outside_trip"],
  ] as const)("checks unnamed hotel %s to %s", async (checkIn, checkOut, expected) => {
    const hotel = { type: "place", id: 1, hotel: { checkIn, checkOut } };
    expect(await run([{ type: "hotels", blocks: [hotel] }])).toContain(expected);
  });
  it.each([
    ["", second, "2025-11-15"],
    [first, "", "2025-11-12"],
    [null, undefined, undefined],
  ] as const)("uses available bounds %s and %s", async (startDate, endDate, outside) => {
    const trip = Object.assign(
      bookingTrip(day(first), day(second), ...(outside ? [day(outside)] : [])),
      { startDate, endDate },
    );
    const { ctx } = mockBookingContext(trip);
    const check = async (day?: string) =>
      (await checkConflicts(ctx, { trip_key: trip.key, day })).content[0]!.text;
    expect((await check()).match(/outside_trip/g) ?? []).toHaveLength(outside ? 1 : 0);
    expect(await check("day 9")).toContain("Choose a day");
  });
  it.each([
    ["09:00", 500, "time_overlap", 20, 124730],
    ["25:00", 150, "invalid_time", 100, 51],
  ] as const)("bounds dense output for %s", async (time, n, kind, count, omitted) => {
    const text = await run([
      day(first, ...Array.from({ length: n }, () => stop("A".repeat(1000), time, "12:00"))),
    ]);
    expect(text.match(new RegExp(kind, "g"))).toHaveLength(count);
    expect(text).toContain(`truncated: ${omitted} more issues omitted`);
    expect(text.length).toBeLessThan(30000);
  });
  it("flags a hotel listed before check-in", async () => {
    const hotel = {
      checkIn: second,
      checkOut: "2025-11-15",
      travelerNames: [],
      confirmationNumber: null,
    };
    expect(await run([day(first, { ...stop("Inn"), hotel })])).toContain("outside_stay: Inn");
  });
  it("reports a day beyond the trip and counts untimed places", async () => {
    const text = await run([
      day("2025-11-16", ...Array.from({ length: 9 }, (_, i) => stop(String(i)))),
    ]);
    expect(text).toContain("outside_trip: Day 2025-11-16");
    expect(text).toContain("busy_day: 9 places");
  });
});

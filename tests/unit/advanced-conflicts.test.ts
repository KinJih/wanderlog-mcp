import { describe, expect, it, vi } from "vitest";
import { checkConflicts } from "../../src/tools/check-conflicts.ts";
import type { PlaceBlock, Section } from "../../src/types.ts";
import { bookingTrip, mockBookingContext, place } from "./helpers/booking-fixtures.ts";

const first = "2025-11-13",
  second = "2025-11-14";
function stop(name: string, startTime: string, endTime: string, ...hours: string[]): PlaceBlock {
  return {
    id: name.charCodeAt(0),
    type: "place",
    place: { ...place(name), opening_hours: { weekday_text: hours } },
    startTime,
    endTime,
  };
}
function day(date: string, ...blocks: PlaceBlock[]): Section {
  return {
    id: Number(date.slice(-2)),
    mode: "dayPlan",
    date,
    type: "normal",
    heading: date,
    blocks,
  };
}
function setup(...days: Section[]) {
  const trip = bookingTrip(...days);
  const { ctx, rest, submit, entry } = mockBookingContext(trip);
  const before = structuredClone(entry.snapshot);
  const resources = vi.fn().mockResolvedValue({});
  const directions = vi.fn().mockResolvedValue({});
  Object.assign(ctx.rest, { getTripResources: resources, getDistanceInfo: directions });
  async function run(day?: string) {
    const result = await checkConflicts(ctx, { trip_key: trip.key, day });
    expect(result.isError).toBeFalsy();
    expect(entry.snapshot).toEqual(before);
    expect(submit).not.toHaveBeenCalled();
    return result.content[0]!.text;
  }
  return { rest, resources, directions, run };
}
describe("advanced visit checks", () => {
  it.each([
    ["Thursday: Closed", "12:00", "13:00", "closed_day"],
    ["星期四：09:00–12:00，14:00–17:00", "12:00", "13:00", "Try arriving at 14:00"],
    [
      "Thursday: 9:00 AM – 12:00 PM, 2:00 PM – 5:00 PM",
      "11:00",
      "15:00",
      "Shorten the visit to end by 12:00",
    ],
    ["Thursday: 8:00 PM – 1:00 AM", "23:30", "01:01", "01:00 next day"],
    ["Thursday: Open 24 hours", "09:00", "10:00", "No conflicts"],
    ["Thursday: 9:00 AM – 12:00 PM", "09:00", "12:00", "No conflicts"],
    ["Thursday: 08:00–12:00, unclear", "15:00", "16:00", "No conflicts"],
    ["Friday: Closed", "09:00", "10:00", "No conflicts"],
  ])("checks %s", async (hours, start, end, expected) => {
    const { run, rest } = setup(day(first, stop("Museum", start, end, hours)));
    expect(await run()).toContain(expected);
    expect(rest.getPlaceDetails).not.toHaveBeenCalled();
  });
  it("uses the previous evening opening and the selected date", async () => {
    const hours = ["Thursday: 20:00–02:00", "Friday: Closed"];
    const { run } = setup(
      day(first, stop("Afternoon", "15:00", "16:00", ...hours)),
      day(second, stop("Night", "00:30", "01:30", ...hours)),
    );
    expect(await run(second)).toContain("No conflicts");
    expect(await run()).toContain("outside_hours");
  });
  it("checks estimated travel after an overnight visit for either day, using saved mode", async () => {
    const { run, resources, directions } = setup(
      day(first, stop("A", "23:30", "00:10")),
      day(second, { ...stop("B", "00:15", "01:00"), travelMode: "walking" }),
    );
    resources.mockResolvedValue({
      distancesBetweenPlaces: { '["A","B","walking"]': { route: { duration: { value: 301 } } } },
    });
    for (const filter of [first, second, undefined])
      expect(await run(filter)).toContain(
        "walking, saved route estimate): 6 min needed, 5 min available",
      );
    expect(directions).not.toHaveBeenCalled();
  });
  it("uses directions and place details once per key", async () => {
    const { run, directions, rest } = setup(
      day(first, stop("A", "10:00", "11:00"), stop("B", "11:01", "12:00")),
      day(second, stop("A", "10:00", "11:00"), stop("B", "11:10", "12:00")),
    );
    directions.mockResolvedValue({ driving: { route: { duration: { value: 600 } } } });
    rest.getPlaceDetails.mockResolvedValueOnce({
      ...place("A"),
      opening_hours: { weekday_text: ["Thursday: Closed"] },
    });
    const text = await run();
    expect(text).toContain("closed_day");
    expect(text.match(/short_transfer/g)).toHaveLength(1);
    expect(directions.mock.calls).toEqual([
      ["A", "B"],
      ["B", "A"],
    ]);
    expect(rest.getPlaceDetails).toHaveBeenCalledTimes(2);
  });
  it("bounds failed lookups and omits missing data", async () => {
    const { run, directions, resources, rest } = setup(
      day(first, ...Array.from({ length: 7 }, (_, i) => stop(String(i), `1${i}:00`, `1${i}:59`))),
    );
    const error = new Error("private");
    for (const fn of [directions, resources, rest.getPlaceDetails]) fn.mockRejectedValue(error);
    const text = await run();
    expect(text).toContain("No conflicts");
    expect(text).not.toContain("private");
    expect(resources).toHaveBeenCalledTimes(1);
    expect(directions).toHaveBeenCalledTimes(4);
    expect(rest.getPlaceDetails).toHaveBeenCalledTimes(4);
  });
});

it.each(["10:10", "09:10", "09:05"])(
  "skips a direct route when booked transport arrives at %s",
  async (time) => {
    const { run, resources } = setup(
      day(first, stop("A", "08:00", "09:00"), stop("B", "10:30", "11:00")),
      {
        ...day(first),
        date: null,
        mode: "placeList",
        type: "transit",
        blocks: [
          {
            id: 9,
            type: "train",
            carrier: "Express",
            depart: { date: first, time: "09:10" },
            arrive: { date: first, time },
          },
        ],
      },
    );
    await run(first);
    expect(resources).not.toHaveBeenCalled();
  },
);

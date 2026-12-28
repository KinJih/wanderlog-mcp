import { expect, it } from "vitest";
import type { Block, Section } from "../../src/types.ts";
import { reserveBookedTimes } from "../../src/tools/optimization-reservations.ts";
import type { OptimizationDay } from "../../src/tools/optimization-solver.ts";
import { bookingTrip, place } from "./helpers/booking-fixtures.ts";

it("reserves an overnight visit from an unselected day", () => {
  const blocks: Block[] = [
    { id: 1, type: "place", place: place("Late visit"), startTime: "23:00", endTime: "02:00" },
  ];
  const section: Section = {
    id: 1,
    type: "normal",
    heading: "",
    mode: "dayPlan",
    date: "2027-04-12",
    blocks,
  };
  const trip = bookingTrip();
  trip.itinerary.sections = [section];
  const day: OptimizationDay = { date: "2027-04-13", startMinute: 0, endMinute: 240 };
  reserveBookedTimes(trip, [day], new Set());
  expect(day.breaks).toEqual([
    {
      name: "Fixed visit on an unselected day",
      startMinute: 0,
      endMinute: 120,
      durationMinutes: 120,
    },
  ]);
});

it("reserves a flight once when consecutive planning windows overlap", () => {
  const trip = bookingTrip({
    type: "flights",
    blocks: [
      {
        id: 1,
        type: "flight",
        depart: { date: "2027-04-12", time: "23:30" },
        arrive: { date: "2027-04-13", time: "01:00" },
      },
    ],
  });
  const days: OptimizationDay[] = [
    { date: "2027-04-12", startMinute: 1320, endMinute: 1560 },
    { date: "2027-04-13", startMinute: 0, endMinute: 240 },
  ];
  reserveBookedTimes(trip, days, new Set());
  expect(days[0]?.breaks).toEqual([
    { name: "Fixed flight booking", startMinute: 1410, endMinute: 1500, durationMinutes: 90 },
  ]);
  expect(days[1]?.breaks).toBeUndefined();
});

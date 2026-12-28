import { describe, expect, it } from "vitest";
import { queenstownTrip } from "../fixtures/queenstown-trip.js";
import type { Block, PlaceBlock, Section } from "../../src/types.js";
import { isPlaceBlock } from "../../src/types.js";
import { planOptimizationOps } from "../../src/tools/optimization-ops.js";
import type { ScheduleDay } from "../../src/tools/optimization-solver.js";

const monday = "2027-04-12";
const tuesday = "2027-04-13";

function place(id: number, fields: Partial<PlaceBlock> = {}) {
  return {
    id,
    type: "place" as const,
    place: { name: "Place " + id, place_id: "place-" + id },
    opaque: { extension: ["keep", id] },
    ...fields,
  };
}

function day(date: string, id: number, blocks: Block[]): Section {
  return { id, type: "normal", mode: "dayPlan", heading: "", date, blocks };
}

function proposed(date: string, entries: [number, number, number][]): ScheduleDay {
  return {
    date,
    stops: entries.map(([id, startMinute, endMinute]) => ({
      id: String(id),
      startMinute,
      endMinute,
      openingHours: "unknown",
    })),
    legs: [],
    breaks: [],
    travelMinutes: 0,
    walkingMeters: 0,
    activeMinutes: 0,
  };
}

function fixture(sections: Section[], days: ScheduleDay[], fixed: number[] = []) {
  const trip = {
    ...queenstownTrip,
    itinerary: { ...queenstownTrip.itinerary, sections },
  };
  const selected = sections
    .filter((section) => section.date !== null)
    .map((section) => ({ section }));
  const places = new Map<PlaceBlock, { id: string; date: string; blockIndex: number }>();
  for (const { section } of selected) {
    section.blocks.forEach((block, blockIndex) => {
      if (isPlaceBlock(block))
        places.set(block, { id: String(block.id), date: section.date!, blockIndex });
    });
  }
  const before = { days: [], travelMinutes: 0, estimatedLegs: 0, unknownHoursStops: 0 };
  return {
    trip,
    resolved: {
      selected,
      places,
      fixedIds: new Set(fixed.map(String)),
      plan: { before, after: { ...before, days }, issues: [], searchLimited: false },
    },
  };
}

describe("planOptimizationOps", () => {
  it("uses minimal selected-place moves across preserved non-place slots", () => {
    const a = place(1, { startTime: "10:00", endTime: "10:30" });
    const b = place(2, { startTime: "09:00", endTime: "09:30" });
    const note = { id: 99, type: "note", opaque: true };
    const booking = place(3, { startTime: "11:30:00", endTime: "12:00:00" });
    const untouched = { ...day(monday, 22, [place(100)]), date: null, mode: "placeList" };
    const { trip, resolved } = fixture(
      [day(monday, 11, [a, note, b, booking]), untouched],
      [
        proposed(monday, [
          [2, 540, 570],
          [1, 600, 630],
          [3, 690, 720],
        ]),
      ],
      [3],
    );
    const original = structuredClone(trip);
    const { ops, expected } = planOptimizationOps(trip, resolved);
    expect(ops).toEqual([
      { p: ["itinerary", "sections", 0, "blocks", 0], lm: 2 },
      { p: ["itinerary", "sections", 0, "blocks", 1], lm: 0 },
    ]);
    expect(expected.itinerary.sections[0]?.blocks).toEqual([b, note, a, booking]);
    expect(expected.itinerary.sections[1]).toEqual(untouched);
    expect(trip).toEqual(original);
  });

  it("uses one move for a same-day rotation and returns no ops when already saved", () => {
    const a = place(1, { startTime: "10:00", endTime: "10:30" });
    const b = place(2, { startTime: "09:00", endTime: "09:30" });
    const c = place(3, { startTime: "09:30", endTime: "10:00" });
    const target = proposed(monday, [
      [2, 540, 570],
      [3, 570, 600],
      [1, 600, 630],
    ]);
    const { trip, resolved } = fixture([day(monday, 11, [a, b, c])], [target]);
    const { ops, expected } = planOptimizationOps(trip, resolved);
    expect(ops).toEqual([{ p: ["itinerary", "sections", 0, "blocks", 0], lm: 2 }]);
    const current = fixture(expected.itinerary.sections, [target]);
    expect(planOptimizationOps(current.trip, current.resolved).ops).toEqual([]);
  });

  it("moves only selected places across days and writes local clocks for overnight visits", () => {
    const a = place(1, { startTime: "2027-04-12T23:30:00", endTime: "2027-04-13T00:30:00" });
    const both = { id: 98, type: "unknown", fields: { resource: [2] } };
    const b = place(2, { startTime: "12:00", endTime: "12:30" });
    const c = place(3);
    const { trip, resolved } = fixture(
      [day(monday, 11, [a, both, b]), day(tuesday, 12, [c])],
      [
        proposed(monday, [
          [2, 720, 750],
          [3, 780, 810],
        ]),
        proposed(tuesday, [[1, 1410, 1470]]),
      ],
      [2],
    );
    const { ops, expected } = planOptimizationOps(trip, resolved);
    expect(ops.filter((op) => "ld" in op).map(({ ld }) => ld)).toEqual([a, c]);
    expect(ops.filter((op) => "li" in op).map(({ li }) => li)).toEqual([
      { ...c, startTime: "13:00", endTime: "13:30" },
      { ...a, startTime: "23:30", endTime: "00:30" },
    ]);
    expect(expected.itinerary.sections[0]?.blocks).toEqual([
      both,
      b,
      { ...c, startTime: "13:00", endTime: "13:30" },
    ]);
    expect(expected.itinerary.sections[1]?.blocks).toEqual([
      { ...a, startTime: "23:30", endTime: "00:30" },
    ]);
  });

  it("patches only changed clock fields of existing flexible places", () => {
    const a = place(1, { startTime: "09:00", endTime: "09:30" });
    const { trip, resolved } = fixture([day(monday, 11, [a])], [proposed(monday, [[1, 540, 600]])]);
    const { ops, expected } = planOptimizationOps(trip, resolved);
    expect(ops).toEqual([
      { p: ["itinerary", "sections", 0, "blocks", 0, "endTime"], od: "09:30", oi: "10:00" },
    ]);
    expect(expected.itinerary.sections[0]?.blocks).toEqual([{ ...a, endTime: "10:00" }]);
  });

  it("replaces an old ISO end date when a visit stops spanning midnight", () => {
    const a = place(1, { startTime: "2027-04-12T23:30:00", endTime: "2027-04-13T00:30:00" });
    const { trip, resolved } = fixture([day(monday, 11, [a])], [proposed(monday, [[1, 0, 30]])]);
    const { expected } = planOptimizationOps(trip, resolved);
    expect(expected.itinerary.sections[0]?.blocks[0]).toMatchObject({
      startTime: "00:00",
      endTime: "00:30",
    });
  });

  it("rejects a cross-day move when a protected block repeats the place ID", () => {
    const duplicate = { id: 1, type: "unknown", data: "preserve" };
    const { trip, resolved } = fixture(
      [day(monday, 11, [place(1)]), day(tuesday, 12, [duplicate])],
      [proposed(monday, []), proposed(tuesday, [[1, 540, 570]])],
    );
    expect(() => planOptimizationOps(trip, resolved)).toThrow(/duplicate/);
    expect(trip.itinerary.sections[1]?.blocks).toEqual([duplicate]);
  });

  it("rejects a contradictory or incomplete proposal before touching the trip", () => {
    const a = place(1, { startTime: "09:00", endTime: "09:30" });
    const b = place(2);
    const days = [day(monday, 11, [a, b]), day(tuesday, 12, [])];
    const cases = [
      [
        proposed(monday, [
          [1, 541, 570],
          [2, 600, 630],
        ]),
        proposed(tuesday, []),
      ],
      [proposed(monday, [[2, 600, 630]]), proposed(tuesday, [[1, 540, 570]])],
      [
        proposed(monday, [
          [1, 540, 570],
          [1, 540, 570],
        ]),
        proposed(tuesday, []),
      ],
      [proposed(monday, [[1, 540, 570]]), proposed(tuesday, [])],
      [
        proposed(monday, [
          [1, 540, 570],
          [2, 600, 2040],
        ]),
        proposed(tuesday, []),
      ],
    ];
    for (const proposedDays of cases) {
      const { trip, resolved } = fixture(days, proposedDays, [1]);
      const before = structuredClone(trip);
      expect(() => planOptimizationOps(trip, resolved)).toThrow();
      expect(trip).toEqual(before);
    }
  });
});

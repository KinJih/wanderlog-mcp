import { describe, expect, it } from "vitest";
import type { OptimizationLeg } from "../../src/tools/optimization-matrix.js";
import {
  optimizeSchedule,
  type OptimizationDay,
  type OptimizationStop,
} from "../../src/tools/optimization-solver.js";

const monday = "2027-04-12";
const tuesday = "2027-04-13";
const window = (startMinute: number, endMinute: number) => ({ startMinute, endMinute });

function day(overrides: Partial<OptimizationDay> = {}): OptimizationDay {
  return { date: monday, ...window(540, 1260), ...overrides };
}

function stop(id: string, overrides: Partial<OptimizationStop> = {}): OptimizationStop {
  return { id, date: monday, durationMinutes: 30, ...overrides };
}

function route(minutes: number, extra: Partial<OptimizationLeg> = {}): OptimizationLeg {
  return { source: "known", mode: "driving", minutes, ...extra } as OptimizationLeg;
}

function matrix(routes: Record<string, OptimizationLeg> = {}) {
  return { get: (from: string, to: string) => routes[`${from}-${to}`] ?? route(10) };
}

describe("optimizeSchedule", () => {
  it("compares the saved order, preserves endpoints, and deterministically shortens a directed route", () => {
    const input = {
      days: [day({ startStopId: "a", endStopId: "d" })],
      stops: [stop("a"), stop("c"), stop("b"), stop("d")],
      matrix: matrix({
        "a-c": route(35),
        "c-b": route(40),
        "b-d": route(30),
        "b-c": route(5),
      }),
    };
    const result = optimizeSchedule(input);
    expect(result.before.days[0]?.stops.map(({ id }) => id)).toEqual(["a", "c", "b", "d"]);
    expect(result.before.travelMinutes).toBe(105);
    expect(result.after?.days[0]?.stops.map(({ id }) => id)).toEqual(["a", "b", "c", "d"]);
    expect(result.after?.travelMinutes).toBe(25);
    expect(result).toEqual(optimizeSchedule(input));
    expect(input.stops.map(({ id }) => id)).toEqual(["a", "c", "b", "d"]);
  });

  it("locks appointments, respects split hours, and schedules a meal after travel", () => {
    const input = {
      days: [
        day({
          ...window(540, 780),
          startStopId: "a",
          endStopId: "b",
          breaks: [{ name: "Meal", ...window(595, 615), durationMinutes: 20 }],
        }),
      ],
      stops: [
        stop("a", { durationMinutes: 40, fixed: true, startMinute: 540 }),
        stop("b", {
          fixed: true,
          startMinute: 625,
          openingWindows: { [monday]: [window(560, 580), window(620, 710)] },
        }),
      ],
      matrix: matrix({ "a-b": route(15) }),
    };
    const result = optimizeSchedule(input);
    expect(result.after?.days[0]?.breaks).toEqual([{ name: "Meal", ...window(595, 615) }]);
    expect(result.after?.days[0]?.stops).toMatchObject([
      { id: "a", ...window(540, 580) },
      { id: "b", ...window(625, 655) },
    ]);

    const invalid = optimizeSchedule({
      ...input,
      stops: [input.stops[0]!, { ...input.stops[1]!, startMinute: 615 }],
    });
    expect(invalid.after).toBeNull();
    expect(invalid.issues).toContainEqual({
      stage: "after",
      code: "opening_hours",
      date: monday,
      stopId: "b",
    });
  });

  it("moves only flexible stops to selected days when enabled and enforces daily load", () => {
    const input = {
      days: [day({ maxActiveMinutes: 30 }), day({ date: tuesday, maxStops: 1 })],
      stops: [stop("a"), stop("b", { fixed: true, startMinute: 605 })],
      matrix: matrix(),
    };
    expect(optimizeSchedule(input).after).toBeNull();
    const result = optimizeSchedule({ ...input, allowDayChanges: true });
    expect(result.after?.days.map(({ date, stops }) => [date, stops.map(({ id }) => id)])).toEqual([
      [monday, ["b"]],
      [tuesday, ["a"]],
    ]);
    expect(result.after?.days[0]?.stops[0]?.startMinute).toBe(605);
    expect(result.before.days[0]?.stops).toMatchObject([
      { id: "a", startMinute: undefined },
      { id: "b", startMinute: 605 },
    ]);
  });

  it("fits across-midnight availability and enforces actual visits across consecutive days", () => {
    const input = {
      days: [day(window(1380, 1530)), day({ date: tuesday, ...window(0, 240) })],
      stops: [
        stop("a", {
          durationMinutes: 90,
          fixed: true,
          startMinute: 1410,
          openingWindows: { [monday]: [window(1440, 1560), window(1300, 1440)] },
        }),
        stop("b", {
          date: tuesday,
          openingWindows: { [tuesday]: [window(-120, 120)] },
        }),
      ],
      matrix: matrix(),
    };
    const result = optimizeSchedule(input);
    expect(result.after?.days[0]?.stops[0]).toMatchObject({ id: "a", ...window(1410, 1500) });
    expect(result.after?.days[1]?.stops[0]).toMatchObject({ id: "b", ...window(60, 90) });
    const overlapping = optimizeSchedule({
      ...input,
      stops: [input.stops[0]!, { ...input.stops[1]!, fixed: true, startMinute: 30 }],
    });
    expect(overlapping.after).toBeNull();
    expect(overlapping.issues).toContainEqual({
      stage: "after",
      code: "fixed_time",
      date: tuesday,
      stopId: "b",
    });
  });

  it("does not infer a visit can continue through a gap in opening hours", () => {
    const result = optimizeSchedule({
      days: [day(window(1380, 1530))],
      stops: [
        stop("a", {
          durationMinutes: 90,
          fixed: true,
          startMinute: 1410,
          openingWindows: { [monday]: [window(1300, 1439), window(1440, 1560)] },
        }),
      ],
      matrix: matrix(),
    });
    expect(result.after).toBeNull();
  });

  it("keeps missing travel out of totals and out of feasible proposals", () => {
    const missing: OptimizationLeg = { source: "missing", mode: "driving", reason: "No data" };
    const input = {
      days: [day({ startStopId: "a" })],
      stops: [stop("a"), stop("b")],
      matrix: matrix({ "a-b": missing }),
    };
    const result = optimizeSchedule(input);
    expect(result.after).toBeNull();
    expect(result.before.travelMinutes).toBeNull();
    expect(result.issues).toContainEqual({
      stage: "after",
      code: "missing_travel",
      date: monday,
      fromId: "a",
      toId: "b",
    });
  });

  it("requires routed distance for a walking limit and sums all walking legs", () => {
    const input = {
      days: [day({ startStopId: "a", maxWalkingMeters: 500 })],
      stops: [stop("a"), stop("b"), stop("c")],
      matrix: matrix({
        "a-b": route(4, { mode: "walking", distanceMeters: 251 }),
        "b-c": route(4, { mode: "walking", distanceMeters: 250 }),
        "a-c": route(4, { mode: "walking", source: "estimated", distanceMeters: 200 }),
      }),
    };
    expect(optimizeSchedule(input).after).toBeNull();
    const loosened = optimizeSchedule({ ...input, days: [day({ startStopId: "a" })] });
    expect(loosened.after?.estimatedLegs).toBe(0);
    expect(loosened.after?.days[0]?.walkingMeters).toBe(501);
  });

  it("shows advisory missing opening data and distinguishes a closure", () => {
    const input = { days: [day()], stops: [stop("a")], matrix: matrix() };
    expect(optimizeSchedule(input).after?.unknownHoursStops).toBe(1);
    const closed = optimizeSchedule({
      ...input,
      stops: [stop("a", { openingWindows: { [monday]: [] } })],
    });
    expect(closed.after).toBeNull();
    expect(closed.issues).toContainEqual({
      stage: "after",
      code: "opening_hours",
      date: monday,
      stopId: "a",
    });
  });

  it("reports when the deterministic budget stops a larger search", () => {
    const result = optimizeSchedule({
      days: [day()],
      stops: Array.from({ length: 12 }, (_, index) => stop(String(index))),
      matrix: matrix(),
    });
    expect(result.after?.days[0]?.stops).toHaveLength(12);
    expect(result.searchLimited).toBe(true);
    expect(result.issues).toContainEqual({ stage: "after", code: "search_limit" });
  });
});

it("preserves recorded times and retains a feasible original order at the search cap", () => {
  const stops = Array.from({ length: 11 }, (_, index) =>
    stop(String(index), {
      durationMinutes: 20,
      ...(index === 1 ? { startMinute: 560, savedEndMinute: 580, fixed: true } : {}),
    }),
  );
  const result = optimizeSchedule({
    days: [day(window(540, 760))],
    stops,
    matrix: { get: () => route(0) },
  });
  expect(result.searchLimited).toBe(true);
  expect(result.after?.days[0]?.stops).toHaveLength(11);
  expect(result.before.days[0]?.stops[0]?.startMinute).toBeUndefined();

  const durationOverride = optimizeSchedule({
    days: [day()],
    stops: [stop("a", { startMinute: 600, savedEndMinute: 630, durationMinutes: 90 })],
    matrix: matrix(),
  });
  expect(durationOverride.before.days[0]?.stops[0]).toMatchObject({
    startMinute: 600,
    endMinute: 630,
  });
  const revised = durationOverride.after?.days[0]?.stops[0];
  expect(revised!.endMinute! - revised!.startMinute!).toBe(90);
});

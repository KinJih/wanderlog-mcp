import type { OptimizationLeg, OptimizationMatrix } from "./optimization-matrix.js";

const MINUTES_PER_DAY = 1440;
export const MAX_OPTIMIZATION_DAYS = 7;
export const MAX_OPTIMIZATION_STOPS = 16;
export const MAX_OPTIMIZATION_BREAKS = 4;
const SEARCH_BUDGET = 60_000;
const BASELINE_BUDGET = 8_000;

type TimeWindow = { startMinute: number; endMinute: number };

export type OptimizationStop = {
  id: string;
  date: string;
  durationMinutes: number;
  startMinute?: number;
  savedEndMinute?: number;
  fixed?: boolean;
  openingWindows?: Readonly<Record<string, readonly TimeWindow[] | undefined>>;
};

type Break = TimeWindow & { name: string; durationMinutes: number };

export type OptimizationDay = TimeWindow & {
  date: string;
  startStopId?: string;
  endStopId?: string;
  maxStops?: number;
  maxActiveMinutes?: number;
  maxWalkingMeters?: number;
  breaks?: readonly Break[];
};

type ScheduledStop = {
  id: string;
  startMinute?: number;
  endMinute?: number;
  openingHours: "known" | "unknown";
};

type ScheduledLeg = { fromId: string; toId: string; leg: OptimizationLeg };
type ScheduledBreak = TimeWindow & { name: string };

export type ScheduleDay = {
  date: string;
  stops: ScheduledStop[];
  legs: ScheduledLeg[];
  breaks: ScheduledBreak[];
  travelMinutes: number | null;
  walkingMeters: number | null;
  activeMinutes: number | null;
};

export type SchedulePlan = {
  days: ScheduleDay[];
  travelMinutes: number | null;
  estimatedLegs: number;
  unknownHoursStops: number;
};

type IssueCode =
  | "invalid_scope"
  | "fixed_endpoint"
  | "fixed_time"
  | "opening_hours"
  | "missing_travel"
  | "walk_limit"
  | "walking_distance_unknown"
  | "daily_load"
  | "day_window"
  | "break_window"
  | "search_limit"
  | "no_feasible_plan";

export type ScheduleIssue = {
  stage: "before" | "after";
  code: IssueCode;
  date?: string;
  stopId?: string;
  fromId?: string;
  toId?: string;
};

export type OptimizationScheduleInput = {
  days: readonly OptimizationDay[];
  stops: readonly OptimizationStop[];
  matrix: Pick<OptimizationMatrix, "get">;
  allowDayChanges?: boolean;
};

export type OptimizationSchedule = {
  before: SchedulePlan;
  after: SchedulePlan | null;
  issues: ScheduleIssue[];
  searchLimited: boolean;
};

type DayState = {
  time: number;
  location?: string;
  pending?: OptimizationStop;
  stops: ScheduledStop[];
  legs: ScheduledLeg[];
  breaks: ScheduledBreak[];
  usedBreaks: number;
  travel: number;
  walking: number | null;
  active: number;
};

type Reporter = (code: IssueCode, details?: Omit<ScheduleIssue, "code" | "stage">) => void;

function totalTravel(legs: readonly ScheduledLeg[]) {
  let total = 0;
  for (const { leg } of legs) {
    if (leg.source === "missing") return null;
    total += leg.minutes;
  }
  return total;
}

function addWalking(total: number | null, leg: OptimizationLeg) {
  if (total === null || leg.mode !== "walking") return total;
  // Straight-line distance cannot bound the length of a real walking route.
  return leg.source === "known" && leg.distanceMeters !== undefined
    ? total + leg.distanceMeters
    : null;
}

function summarize(days: ScheduleDay[]): SchedulePlan {
  return {
    days,
    travelMinutes: days.some((day) => day.travelMinutes === null)
      ? null
      : days.reduce((sum, day) => sum + day.travelMinutes!, 0),
    estimatedLegs: days.reduce(
      (sum, day) => sum + day.legs.filter(({ leg }) => leg.source === "estimated").length,
      0,
    ),
    unknownHoursStops: days.reduce(
      (sum, day) => sum + day.stops.filter((stop) => stop.openingHours === "unknown").length,
      0,
    ),
  };
}

function describeStop(stop: OptimizationStop, date: string, startMinute: number | undefined) {
  return {
    id: stop.id,
    startMinute,
    endMinute: startMinute === undefined ? undefined : startMinute + stop.durationMinutes,
    openingHours:
      stop.openingWindows?.[date] === undefined ? ("unknown" as const) : ("known" as const),
  };
}

function originalPlan({ days, stops, matrix }: OptimizationScheduleInput): SchedulePlan {
  return summarize(
    days.map(({ date }) => {
      const visits = stops.filter((stop) => stop.date === date);
      const legs = visits.slice(1).map((to, i) => {
        const fromId = visits[i]!.id;
        return { fromId, toId: to.id, leg: matrix.get(fromId, to.id) };
      });
      return {
        date,
        stops: visits.map((stop) => ({
          ...describeStop(stop, date, stop.startMinute),
          endMinute: stop.savedEndMinute,
        })),
        legs,
        breaks: [],
        travelMinutes: totalTravel(legs),
        walkingMeters: legs.reduce((total, { leg }) => addWalking(total, leg), 0 as number | null),
        activeMinutes: null,
      };
    }),
  );
}

function joinOpeningWindows(windows: readonly TimeWindow[] | undefined) {
  if (windows === undefined) return;
  const merged: TimeWindow[] = [];
  for (const window of [...windows].sort((a, b) => a.startMinute - b.startMinute)) {
    const previous = merged.at(-1);
    if (previous && window.startMinute <= previous.endMinute) {
      previous.endMinute = Math.max(previous.endMinute, window.endMinute);
    } else {
      merged.push({ ...window });
    }
  }
  return merged;
}

function calendarMinute(date: string) {
  const value = new Date(date + "T00:00:00.000Z");
  return Number.isFinite(value.getTime()) && value.toISOString().slice(0, 10) === date
    ? value.getTime() / 60_000
    : NaN;
}

function validWindow(window: TimeWindow) {
  return (
    Number.isSafeInteger(window.startMinute) &&
    Number.isSafeInteger(window.endMinute) &&
    window.startMinute >= 0 &&
    window.endMinute > window.startMinute &&
    window.endMinute <= MINUTES_PER_DAY * 2
  );
}

function validScope({ days, stops }: OptimizationScheduleInput) {
  if (
    days.length === 0 ||
    days.length > MAX_OPTIMIZATION_DAYS ||
    stops.length === 0 ||
    stops.length > MAX_OPTIMIZATION_STOPS
  ) {
    return false;
  }
  const dates = new Set(days.map(({ date }) => date));
  const ids = new Set(stops.map(({ id }) => id));
  if (dates.size !== days.length || ids.size !== stops.length) return false;
  for (const day of days) {
    if (
      !Number.isFinite(calendarMinute(day.date)) ||
      !validWindow(day) ||
      day.startMinute >= MINUTES_PER_DAY ||
      (day.breaks?.length ?? 0) > MAX_OPTIMIZATION_BREAKS ||
      [day.maxStops, day.maxActiveMinutes, day.maxWalkingMeters].some(
        (limit) => limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0),
      )
    ) {
      return false;
    }
    if (
      day.breaks?.some(
        (period) =>
          !validWindow(period) ||
          !Number.isSafeInteger(period.durationMinutes) ||
          period.durationMinutes <= 0 ||
          period.durationMinutes > period.endMinute - period.startMinute,
      )
    ) {
      return false;
    }
    for (const id of [day.startStopId, day.endStopId]) {
      if (id !== undefined && !stops.some((stop) => stop.id === id && stop.date === day.date)) {
        return false;
      }
    }
  }
  return stops.every(
    (stop) =>
      dates.has(stop.date) &&
      Number.isSafeInteger(stop.durationMinutes) &&
      stop.durationMinutes > 0 &&
      stop.durationMinutes <= MINUTES_PER_DAY &&
      (stop.startMinute === undefined ||
        (Number.isSafeInteger(stop.startMinute) &&
          stop.startMinute >= 0 &&
          stop.startMinute < MINUTES_PER_DAY)),
  );
}

function placeBreak(state: DayState, day: OptimizationDay, index: number, report: Reporter) {
  const period = day.breaks![index]!;
  const startMinute = Math.max(state.time, period.startMinute);
  const endMinute = startMinute + period.durationMinutes;
  if (endMinute > period.endMinute || endMinute > day.endMinute) {
    report("break_window", { date: day.date });
    return;
  }
  return {
    ...state,
    time: endMinute,
    breaks: [...state.breaks, { name: period.name, startMinute, endMinute }],
    usedBreaks: state.usedBreaks | (1 << index),
  };
}

function moveTo(
  state: DayState,
  day: OptimizationDay,
  matrix: OptimizationScheduleInput["matrix"],
  stop: OptimizationStop,
  report: Reporter,
): DayState | undefined {
  const fromId = state.location;
  if (fromId === undefined || state.pending) return state;
  const leg = matrix.get(fromId, stop.id);
  const details = { date: day.date, fromId, toId: stop.id };
  if (leg.source === "missing") {
    report("missing_travel", details);
    return;
  }
  const walking = addWalking(state.walking, leg);
  if (day.maxWalkingMeters !== undefined) {
    if (walking === null) {
      report("walking_distance_unknown", details);
      return;
    }
    if (walking > day.maxWalkingMeters) {
      report("walk_limit", details);
      return;
    }
  }
  return {
    ...state,
    location: stop.id,
    time: state.time + leg.minutes,
    active: state.active + leg.minutes,
    walking,
    travel: state.travel + leg.minutes,
    legs: [...state.legs, { fromId, toId: stop.id, leg }],
  };
}

function visit(
  state: DayState,
  day: OptimizationDay,
  stop: OptimizationStop,
  baseline: boolean,
  report: Reporter,
): DayState | undefined {
  const details = { date: day.date, stopId: stop.id };
  const duration = stop.durationMinutes;
  if (
    state.stops.length >= (day.maxStops ?? Infinity) ||
    state.active + duration > (day.maxActiveMinutes ?? Infinity)
  ) {
    report("daily_load", details);
    return;
  }
  const fixed = baseline || stop.fixed ? stop.startMinute : undefined;
  if (fixed !== undefined && fixed < state.time) {
    report("fixed_time", details);
    return;
  }
  const start = fixed ?? state.time;
  const windows = stop.openingWindows?.[day.date];
  let startMinute = start;
  if (windows !== undefined) {
    startMinute = Infinity;
    for (const window of windows) {
      const candidate = Math.max(window.startMinute, start);
      if (
        (fixed === undefined || candidate === fixed) &&
        candidate + duration <= window.endMinute
      ) {
        startMinute = Math.min(candidate, startMinute);
      }
    }
    if (!Number.isFinite(startMinute)) {
      report("opening_hours", details);
      return;
    }
  }
  const endMinute = startMinute + duration;
  // A stop belongs to the calendar day on which its visit starts. Its tail may cross midnight.
  if (endMinute > day.endMinute || startMinute >= MINUTES_PER_DAY) {
    report("day_window", details);
    return;
  }
  return {
    ...state,
    time: endMinute,
    location: stop.id,
    pending: undefined,
    active: state.active + duration,
    stops: [...state.stops, describeStop(stop, day.date, startMinute)],
  };
}

function ranking(plan: SchedulePlan, originalDays: ReadonlyMap<string, string>) {
  let moved = 0;
  let load = 0;
  for (const day of plan.days) {
    moved += day.stops.filter((stop) => originalDays.get(stop.id) !== day.date).length;
    load += (day.activeMinutes ?? 0) ** 2;
  }
  return [plan.travelMinutes ?? Infinity, plan.estimatedLegs, plan.unknownHoursStops, load, moved];
}

function improves(candidate: number[], existing: number[]) {
  for (let i = 0; i < candidate.length; i++) {
    if (candidate[i] !== existing[i]) return candidate[i]! < existing[i]!;
  }
  return false;
}

function findSchedule(
  input: OptimizationScheduleInput,
  baseline: boolean,
  report: Reporter,
  incumbent?: SchedulePlan,
) {
  const { days, matrix, stops } = input;
  const originalDays = new Map(stops.map(({ id, date }) => [id, date]));
  const anchors = new Set(days.flatMap((day) => [day.startStopId, day.endStopId]));
  const mayMove = (stop: OptimizationStop) =>
    !baseline && input.allowDayChanges && !stop.fixed && !anchors.has(stop.id);
  let best = incumbent;
  let bestRank = incumbent && ranking(incumbent, originalDays);
  let steps = baseline ? BASELINE_BUDGET : SEARCH_BUDGET;
  let limited = false;

  function enterDay(
    index: number,
    remaining: readonly OptimizationStop[],
    end: number,
    done: ScheduleDay[],
  ) {
    const selectedDay = days[index];
    if (!selectedDay) {
      if (remaining.length) return;
      const plan = summarize(done);
      const score = ranking(plan, originalDays);
      if (!bestRank || improves(score, bestRank)) {
        best = plan;
        bestRank = score;
      }
      return;
    }
    const day = selectedDay;
    const midnight = calendarMinute(day.date);
    const previousTravel = done.reduce((sum, item) => sum + item.travelMinutes!, 0);
    const periods = day.breaks ?? [];
    const allBreaks = (1 << periods.length) - 1;
    const lastDay = index === days.length - 1;
    const mustVisit = (stop: OptimizationStop) =>
      lastDay || (!mayMove(stop) && stop.date === day.date);

    function step(state: DayState, unvisited: readonly OptimizationStop[]) {
      if (limited || (baseline && best)) return;
      if (steps-- <= 0) {
        limited = true;
        return;
      }
      if (bestRank && state.travel + previousTravel > bestRank[0]!) return;

      const first = state.stops[0]?.id;
      const last = state.stops.at(-1)?.id;
      const mandatory = unvisited.filter(mustVisit);
      const endpointsMet =
        (day.startStopId === undefined || first === day.startStopId) &&
        (day.endStopId === undefined || last === day.endStopId);
      if (!state.pending && !mandatory.length && endpointsMet && state.usedBreaks === allBreaks) {
        const record = {
          date: day.date,
          stops: state.stops,
          legs: state.legs,
          breaks: state.breaks,
          travelMinutes: state.travel,
          walkingMeters: state.walking,
          activeMinutes: state.active,
        };
        const occupied = state.stops.length || state.breaks.length;
        enterDay(index + 1, unvisited, occupied ? midnight + state.time : end, [...done, record]);
        if (limited || (baseline && best)) return;
      }

      if (state.stops.length + mandatory.length > (day.maxStops ?? Infinity)) {
        report("daily_load", { date: day.date });
        return;
      }

      const outstandingBreaks = periods
        .map((_period, i) => i)
        .filter((i) => !(state.usedBreaks & (1 << i)));
      for (const i of outstandingBreaks) {
        const next = placeBreak(state, day, i, report);
        if (next) step(next, unvisited);
      }

      const eligible = unvisited.filter((stop) => stop.date === day.date || mayMove(stop));
      const candidates = state.pending
        ? [state.pending]
        : baseline
          ? eligible.slice(0, 1)
          : eligible;
      const transfers = candidates.flatMap((stop) => {
        if (
          (first === undefined && day.startStopId !== undefined && day.startStopId !== stop.id) ||
          (day.endStopId !== undefined && last === day.endStopId) ||
          (stop.id === day.endStopId && mandatory.some((other) => other.id !== stop.id))
        ) {
          report("fixed_endpoint", { date: day.date, stopId: stop.id });
          return [];
        }
        const arrived = moveTo(state, day, matrix, stop, report);
        return arrived ? [{ stop, arrived }] : [];
      });
      if (!baseline) {
        transfers.sort(
          (a, b) =>
            a.arrived.time - b.arrived.time ||
            (a.stop.fixed ? (a.stop.startMinute ?? Infinity) : Infinity) -
              (b.stop.fixed ? (b.stop.startMinute ?? Infinity) : Infinity),
        );
      }
      for (const { stop, arrived } of transfers) {
        const next = visit(arrived, day, stop, baseline, report);
        if (next)
          step(
            next,
            unvisited.filter(({ id }) => id !== stop.id),
          );

        if (state.location !== undefined && !state.pending) {
          for (const i of outstandingBreaks) {
            const nextBreak = placeBreak(arrived, day, i, report);
            if (nextBreak) step({ ...nextBreak, pending: stop }, unvisited);
          }
        }
        if (limited || (baseline && best)) return;
      }
    }

    step(
      {
        time: Math.max(day.startMinute, end - midnight),
        active: 0,
        walking: 0,
        travel: 0,
        stops: [],
        legs: [],
        breaks: [],
        usedBreaks: 0,
      },
      remaining,
    );
  }

  enterDay(0, stops, -Infinity, []);
  return { plan: best, limited };
}

function issueCollector(stage: ScheduleIssue["stage"]) {
  const recorded = new Map<string, ScheduleIssue>();
  const report: Reporter = (code, details) => {
    const key = JSON.stringify([code, details]);
    if (recorded.size < 24 && !recorded.has(key)) recorded.set(key, { stage, code, ...details });
  };
  return { report, issues: () => [...recorded.values()] };
}

export function optimizeSchedule(input: OptimizationScheduleInput): OptimizationSchedule {
  if (!validScope(input)) {
    return {
      before: summarize([]),
      after: null,
      issues: [{ stage: "after", code: "invalid_scope" }],
      searchLimited: false,
    };
  }
  const ordered = {
    ...input,
    days: [...input.days].sort((a, b) => calendarMinute(a.date) - calendarMinute(b.date)),
    stops: input.stops.map((stop) => ({
      ...stop,
      openingWindows: Object.fromEntries(
        input.days.map(({ date }) => [date, joinOpeningWindows(stop.openingWindows?.[date])]),
      ),
    })),
  };
  const beforeReport = issueCollector("before");
  const afterReport = issueCollector("after");
  const baseline = {
    ...ordered,
    stops: ordered.stops.map((stop) => ({
      ...stop,
      durationMinutes:
        stop.startMinute !== undefined && stop.savedEndMinute !== undefined
          ? stop.savedEndMinute - stop.startMinute
          : stop.durationMinutes,
    })),
  };
  const before = findSchedule(baseline, true, beforeReport.report);
  const sameDurations = baseline.stops.every(
    (stop, index) => stop.durationMinutes === ordered.stops[index]?.durationMinutes,
  );
  const incumbent = sameDurations ? before.plan : findSchedule(ordered, true, () => {}).plan;
  const after = findSchedule(ordered, false, afterReport.report, incumbent);
  return {
    before: originalPlan(ordered),
    after: after.plan ?? null,
    issues: [
      ...(before.plan ? [] : beforeReport.issues()),
      ...(after.plan ? [] : afterReport.issues()),
      ...(!after.plan && !after.limited
        ? [{ stage: "after", code: "no_feasible_plan" } as const]
        : []),
      ...(before.limited ? [{ stage: "before", code: "search_limit" } as const] : []),
      ...(after.limited ? [{ stage: "after", code: "search_limit" } as const] : []),
    ],
    searchLimited: before.limited || after.limited,
  };
}

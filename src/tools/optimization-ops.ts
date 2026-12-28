import { isDeepStrictEqual } from "node:util";
import { WanderlogValidationError } from "../errors.js";
import { applyOp, type Json0Op } from "../ot/apply.js";
import {
  isPlaceBlock,
  type Block,
  type PlaceBlock,
  type Section,
  type TripPlan,
} from "../types.js";
import type { OptimizationSchedule, ScheduleDay } from "./optimization-solver.js";
import { localClockMinutes } from "./shared.js";

type ResolvedPlan = {
  plan: OptimizationSchedule;
  selected: readonly { section: Section }[];
  places: ReadonlyMap<PlaceBlock, { id: string; date: string; blockIndex: number }>;
  fixedIds: ReadonlySet<string>;
};

type Item = { block: Block; movable: boolean; nextBlock?: PlaceBlock };
type DayPatch = {
  path: Json0Op["p"];
  current: Item[];
  target: Item[];
};

const DAY = 1440;
const TIME_FIELDS = ["startTime", "endTime"] as const;

function inconsistent(): never {
  throw new WanderlogValidationError(
    "The optimization no longer matches the selected trip or would change a protected reservation. Prepare a new proposal.",
  );
}

function localTime(minutes: number) {
  return [Math.floor((minutes % DAY) / 60), minutes % 60]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
}

function schedulePlace(item: Item, stop: ScheduleDay["stops"][number], changingDay: boolean) {
  const { startMinute, endMinute } = stop;
  if (
    startMinute === undefined ||
    endMinute === undefined ||
    !Number.isSafeInteger(startMinute) ||
    !Number.isSafeInteger(endMinute) ||
    startMinute < 0 ||
    startMinute >= DAY ||
    endMinute <= startMinute
  )
    inconsistent();

  const block = item.block as PlaceBlock;
  if (!item.movable) {
    const oldStart = localClockMinutes(block.startTime);
    const oldEnd = localClockMinutes(block.endTime);
    if (
      (oldStart !== undefined && oldStart !== startMinute) ||
      (oldEnd !== undefined && oldEnd !== endMinute % DAY)
    )
      inconsistent();
    return;
  }

  if (endMinute - startMinute >= DAY) {
    throw new WanderlogValidationError(
      "Wanderlog's saved clocks cannot represent a visit lasting 24 hours or longer.",
    );
  }
  const oldStart = localClockMinutes(block.startTime);
  const oldEnd = localClockMinutes(block.endTime);
  const oldOvernight = oldStart !== undefined && oldEnd !== undefined && oldEnd < oldStart;
  const startTime =
    !changingDay && oldStart === startMinute ? block.startTime : localTime(startMinute);
  const endTime =
    !changingDay && oldEnd === endMinute % DAY && oldOvernight === endMinute >= DAY
      ? block.endTime
      : localTime(endMinute);
  item.nextBlock = { ...block, startTime, endTime };
}

// Flexible places fill the existing slots between fixed places. Other blocks
// keep their order and are never the subject of an operation.
function fillPlaceSlots(current: Item[], places: Item[], fixed: ReadonlySet<Item>) {
  const target: Item[] = [];
  let placeIndex = 0;
  function fillSlotsUntil(anchor?: Item) {
    while (placeIndex < places.length && places[placeIndex] !== anchor) {
      const item = places[placeIndex++]!;
      if (!item.movable) inconsistent();
      target.push(item);
    }
    if (anchor) {
      if (places[placeIndex++] !== anchor) inconsistent();
      target.push(anchor);
    }
  }

  for (const item of current) {
    if (fixed.has(item)) {
      fillSlotsUntil(item);
    } else if (!item.movable) {
      target.push(item);
    } else if (places[placeIndex]?.movable) {
      target.push(places[placeIndex++]!);
    }
  }
  fillSlotsUntil();
  return target;
}

// Keep a longest subsequence of flexible places within each protected gap.
function stableItems(current: Item[], target: Item[]) {
  const targetIndices = new Map(target.map((item, index) => [item, index]));
  const anchors = new Map<Item, Item | undefined>();
  let anchor: Item | undefined;
  for (const item of target) {
    if (item.movable) anchors.set(item, anchor);
    else anchor = item;
  }

  const stable = new Set<Item>();
  let gap: Item[] = [];
  anchor = undefined;
  function keepGap() {
    const runs: Item[][] = [];
    for (const item of gap) {
      let best: Item[] = [];
      for (const run of runs) {
        const previous = run.at(-1)!;
        if (targetIndices.get(previous)! < targetIndices.get(item)! && run.length > best.length)
          best = run;
      }
      runs.push([...best, item]);
    }
    const longest = runs.reduce<Item[]>((a, b) => (a.length >= b.length ? a : b), []);
    for (const item of longest) stable.add(item);
    gap = [];
  }
  for (const item of current) {
    if (!item.movable) {
      keepGap();
      stable.add(item);
      anchor = item;
    } else if (anchors.has(item) && anchors.get(item) === anchor) {
      gap.push(item);
    }
  }
  keepGap();
  return stable;
}

function addDayOps({ path, current, target }: DayPatch, ops: Json0Op[]) {
  const stable = stableItems(current, target);
  const existing = new Set(current);
  let next: Item | undefined;
  for (let index = target.length - 1; index >= 0; index--) {
    const item = target[index]!;
    if (!stable.has(item)) {
      if (!item.movable) inconsistent();
      const destination = next === undefined ? current.length : current.indexOf(next);
      if (existing.has(item)) {
        const from = current.indexOf(item);
        const to = destination - (from < destination ? 1 : 0);
        if (from !== to) {
          ops.push({ p: [...path, from], lm: to });
          current.splice(from, 1);
          current.splice(to, 0, item);
        }
      } else {
        ops.push({ p: [...path, destination], li: item.nextBlock });
        current.splice(destination, 0, item);
      }
    }
    next = item;
  }
  if (current.some((item, index) => item !== target[index]) || current.length !== target.length)
    inconsistent();

  target.forEach((item, index) => {
    if (!existing.has(item) || !item.nextBlock) return;
    const block = item.block as PlaceBlock;
    for (const field of TIME_FIELDS) {
      if (block[field] !== item.nextBlock[field]) {
        ops.push({
          p: [...path, index, field],
          oi: item.nextBlock[field],
          ...(block[field] !== undefined && { od: block[field] }),
        });
      }
    }
  });
}

export function planOptimizationOps(
  trip: TripPlan,
  { plan, selected, places, fixedIds }: ResolvedPlan,
): { ops: Json0Op[]; expected: TripPlan } {
  if (!plan.after)
    throw new WanderlogValidationError(
      "A feasible optimization proposal is required before saving.",
    );

  const days = new Map<string, DayPatch>();
  const byId = new Map<string, { date: string; item: Item }>();
  const fixed = new Set<Item>();
  const sections = trip.itinerary.sections;

  const sectionIds = new Set<number>();
  const blockIds = new Set<number>();
  function recordIdentity(ids: Set<number>, id: number | undefined) {
    if (id === undefined || !Number.isSafeInteger(id) || ids.has(id)) {
      throw new WanderlogValidationError(
        "The trip has missing or duplicate section or block identities. The proposal can be reviewed, but cannot be applied safely.",
      );
    }
    ids.add(id);
  }
  for (const section of sections) {
    recordIdentity(sectionIds, section.id);
    for (const block of section.blocks) recordIdentity(blockIds, block?.id);
  }

  for (const { section } of selected) {
    const index = sections.indexOf(section);
    if (index < 0 || !section.date || days.has(section.date)) inconsistent();
    const date = section.date;
    const current = section.blocks.map((block, blockIndex) => {
      const place = block && isPlaceBlock(block) ? places.get(block) : undefined;
      const item = { block, movable: place !== undefined && !fixedIds.has(place.id) };
      if (place) {
        if (place.date !== date || place.blockIndex !== blockIndex || byId.has(place.id))
          inconsistent();
        byId.set(place.id, { date, item });
        if (!item.movable) fixed.add(item);
      }
      return item;
    });
    days.set(date, { path: ["itinerary", "sections", index, "blocks"], current, target: [] });
  }

  if (
    byId.size !== places.size ||
    plan.after.days.length !== days.size ||
    [...fixedIds].some((id) => !byId.has(id))
  )
    inconsistent();

  const visitedDays = new Set<string>();
  const visitedStops = new Set<string>();
  for (const { date, stops } of plan.after.days) {
    const patch = days.get(date);
    if (!patch || visitedDays.has(date)) inconsistent();
    visitedDays.add(date);
    const ordered = stops.map((stop) => {
      const placement = byId.get(stop.id);
      if (
        !placement ||
        visitedStops.has(stop.id) ||
        (!placement.item.movable && placement.date !== date)
      )
        inconsistent();
      visitedStops.add(stop.id);
      schedulePlace(placement.item, stop, placement.date !== date);
      return placement.item;
    });
    patch.target = fillPlaceSlots(patch.current, ordered, fixed);
  }
  if (visitedStops.size !== byId.size) inconsistent();

  const ops: Json0Op[] = [];
  // Remove cross-day places before inserting them to avoid transient duplicate IDs.
  for (const { path, current, target } of days.values()) {
    const wanted = new Set(target);
    for (let i = current.length - 1; i >= 0; i--) {
      const item = current[i]!;
      if (wanted.has(item)) continue;
      if (!item.movable) inconsistent();
      ops.push({ p: [...path, i], ld: item.block });
      current.splice(i, 1);
    }
  }
  for (const patch of days.values()) addDayOps(patch, ops);

  const expected = applyOp(trip, ops);
  for (const { path, target } of days.values()) {
    const saved = expected.itinerary.sections[path[2] as number]?.blocks;
    if (
      !isDeepStrictEqual(
        saved,
        target.map(({ block, nextBlock }) => nextBlock ?? block),
      )
    )
      inconsistent();
  }
  return { ops, expected };
}

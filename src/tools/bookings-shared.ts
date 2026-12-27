// Ported from ajivatthamaka/wanderlog-mcp commit ee69ae2 (MIT).
import { isDeepStrictEqual } from "node:util";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import type { Block, TripPlan } from "../types.js";

type Path = Json0Op["p"];

export function requireBookingBlockId(blockId: unknown): number {
  if (typeof blockId !== "number" || !Number.isSafeInteger(blockId)) {
    throw new WanderlogError(
      "Cannot edit booking: the selected booking has a missing or invalid block ID.",
      "invalid_block_id",
    );
  }
  return blockId;
}

export function findBlocksById(trip: TripPlan, blockId: number) {
  const matches: Array<{ sectionIndex: number; blockIndex: number; block: Block }> = [];
  trip.itinerary.sections.forEach((section, sectionIndex) => {
    section.blocks.forEach((block, blockIndex) => {
      if (block.id === blockId) matches.push({ sectionIndex, blockIndex, block });
    });
  });
  return matches;
}

export function findBookingWriteTarget(trip: TripPlan, blockId: number) {
  const [target, duplicate] = findBlocksById(trip, blockId);
  if (duplicate) {
    throw new WanderlogError(
      `Cannot edit booking: block ID ${blockId} is shared by multiple blocks in this trip.`,
      "duplicate_block_id",
    );
  }
  return target;
}

/** Replace an existing key or insert a missing one. */
export function setField(path: Path, oldValue: unknown, newValue: unknown): Json0Op {
  return oldValue === undefined
    ? { p: path, oi: newValue }
    : { p: path, od: oldValue, oi: newValue };
}

export function changedFields(
  existing: Record<string, unknown> | null | undefined,
  patch: Record<string, unknown>,
): Array<[string, unknown]> {
  return Object.entries(patch).filter(
    ([key, value]) => value !== undefined && !isDeepStrictEqual(existing?.[key], value),
  );
}

/** Patch only supplied keys, inserting the parent first if it is absent. */
export function patchObject(
  base: Path,
  parentKey: string,
  parent: Record<string, unknown> | null | undefined,
  patch: Record<string, unknown>,
): Json0Op[] {
  const changes = changedFields(parent, patch);
  if (changes.length === 0) return [];
  const path = [...base, parentKey];
  if (parent == null) return [setField(path, parent, Object.fromEntries(changes))];
  return changes.map(([key, value]) => setField([...path, key], parent[key], value));
}

// Treat local timestamps as wall clocks on a single scale. If a stored clock
// is missing or unreadable, use the end of the range most favorable to the leg.
function localTimestamp(date: string, time: string | undefined, fallback: string): number {
  const timestamp = Date.parse(`${date}T${time ?? fallback}Z`);
  return Number.isNaN(timestamp) ? Date.parse(`${date}T${fallback}Z`) : timestamp;
}

export function validateLocalReversal(
  depart: { date?: string; time?: string },
  arrive: { date?: string; time?: string },
) {
  if (!depart.date || !arrive.date) return;
  // UTC-12 to UTC+14 spans 26 hours.
  const earliestDeparture = localTimestamp(depart.date, depart.time, "00:00");
  const latestArrival = localTimestamp(arrive.date, arrive.time, "23:59");
  if (earliestDeparture - latestArrival > 26 * 60 * 60 * 1000) {
    throw new WanderlogValidationError(
      "Local arrival cannot precede departure by more than 26 hours. Check the dates and times.",
    );
  }
}

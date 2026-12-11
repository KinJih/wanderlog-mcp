// Ported from ajivatthamaka/wanderlog-mcp commit ee69ae2 (MIT).
import { isDeepStrictEqual } from "node:util";
import { WanderlogError } from "../errors.js";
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

export function findBookingBlocksById(trip: TripPlan, blockId: number) {
  const matches: Array<{ sectionIndex: number; blockIndex: number; block: Block }> = [];
  trip.itinerary.sections.forEach((section, sectionIndex) => {
    section.blocks.forEach((block, blockIndex) => {
      if (block.id === blockId) matches.push({ sectionIndex, blockIndex, block });
    });
  });
  return matches;
}

export function findBookingWriteTarget(trip: TripPlan, blockId: number) {
  const [target, duplicate] = findBookingBlocksById(trip, blockId);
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

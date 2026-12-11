// Ported from ajivatthamaka/wanderlog-mcp commit ee69ae2 (MIT).
import { isDeepStrictEqual } from "node:util";
import type { Json0Op } from "../ot/apply.js";

type Path = Json0Op["p"];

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

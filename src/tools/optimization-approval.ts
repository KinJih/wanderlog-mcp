import { createHash, randomBytes } from "node:crypto";
import type { CacheEntry } from "../cache/trip-cache.js";
import { WanderlogValidationError } from "../errors.js";
import { orderedKeys } from "../ordered-keys.js";
import type { Json0Op } from "../ot/apply.js";
import type { TripPlan } from "../types.js";

const ttl = 600_000;
const approvals = new Map<
  string,
  { intent: string; snapshot: string; plan: string; expires: number }
>();

export function optimizationDigest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value, orderedKeys)).digest("hex");
}

export function optimizationDocument(trip: TripPlan) {
  return [
    trip.id,
    trip.key,
    trip.userId,
    trip.title,
    trip.privacy,
    trip.schemaVersion,
    trip.startDate,
    trip.endDate,
    trip.itinerary,
  ];
}

export function approvalSnapshot(entry: Pick<CacheEntry, "snapshot" | "version">) {
  return optimizationDigest([entry.version, entry.snapshot]);
}

export function createOptimizationApproval(intent: string, snapshot: string, ops: Json0Op[]) {
  const now = Date.now();
  for (const [token, approval] of approvals) {
    if (approval.expires <= now) approvals.delete(token);
  }
  if (approvals.size >= 256) approvals.delete(approvals.keys().next().value!);
  const token = randomBytes(32).toString("hex");
  approvals.set(optimizationDigest(token), {
    intent,
    snapshot,
    plan: optimizationDigest(ops),
    expires: now + ttl,
  });
  return token;
}

export function staleOptimization(): never {
  throw new WanderlogValidationError(
    "The approval expired or the trip or proposal changed. Preview again before saving.",
  );
}

export function takeOptimizationApproval(token: string, intent: string) {
  const key = optimizationDigest(token);
  const approval = approvals.get(key);
  if (!approval || approval.intent !== intent || approval.expires <= Date.now())
    staleOptimization();
  approvals.delete(key);
  return approval;
}

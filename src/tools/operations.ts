import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { orderedKeys } from "../ordered-keys.js";
import type { AppContext } from "../context.js";
import { applyOp, type Json0Op } from "../ot/apply.js";
import type { ToolResult, TripPlan } from "../types.js";
import { runWithPreview } from "./preview.js";
import { submitOp } from "./shared.js";
import { assertCredentialFree, planRestore, saveBackup } from "./trip-backup.js";

export const listOperationsInputSchema = z.strictObject({ trip_key: z.string().min(1) });
export const undoOperationInputSchema = listOperationsInputSchema.extend({
  operation_id: z.uuid(),
  preview: z.boolean().default(true),
  preview_token: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export const listOperationsDescription =
  "List recent undoable itinerary edits made by this account through this server, newest first. History is limited to one hour and cleared on restart. Only acknowledged section/block edits are recorded.";
export const undoOperationDescription =
  "Undo one recorded itinerary operation, including an entire batch. Preview first and show the impact. After approval repeat with preview false and the preview_token. Ask collaborators to pause edits. Saves a private local backup before writing. Conflicting changes require manual review.";

// Process-local records contain inverse patches, never whole trip snapshots or trip keys.
// Enforce global limits across accounts, even when nobody calls list_operations.
const key = randomBytes(32);
const maxBytes = 4 * 1024 * 1024;
const lifetime = 3600000;
type RecordData = {
  id: string;
  user: number;
  trip: number;
  version: number;
  created: number;
  changes: number;
  inverse: Json0Op[];
  sections: number[];
  blocks: number[];
  guard: string;
};
type Stored = {
  pending?: boolean;
  body: string;
  signature: string;
  bytes: number;
  timer: NodeJS.Timeout;
};
const records = new Map<string, Stored>();
let bytes = 0;
function forget(id: string) {
  const stored = records.get(id);
  if (!stored) return;
  clearTimeout(stored.timer);
  records.delete(id);
  bytes -= stored.bytes;
}

function sign(body: string) {
  return createHmac("sha256", key).update(body).digest("hex");
}
function read(id: string, ctx: AppContext, trip: TripPlan, version: number) {
  const stored = records.get(id);
  if (!stored || stored.pending || sign(stored.body) !== stored.signature) return;
  const data = JSON.parse(stored.body) as RecordData;
  if (
    data.id === id &&
    data.user === ctx.userId &&
    data.trip === trip.id &&
    data.version <= version &&
    Date.now() >= data.created &&
    Date.now() - data.created < lifetime
  )
    return data;
}

// The inverse reconciles lists by stable ID. Reject changed list topology and
// touched content, but allow later edits to unrelated blocks to survive.
function fingerprint(trip: TripPlan, sections: number[], blocks: number[]) {
  const sectionIds = new Set<number>(),
    blockIds = new Set<number>();
  const touchedSections = new Set(sections),
    touchedBlocks = new Set(blocks);
  function unique(set: Set<number>, id: number) {
    if (!Number.isSafeInteger(id) || set.has(id)) throw new Error("Ambiguous ID");
    set.add(id);
  }
  const shape = trip.itinerary.sections.map(({ blocks: items, ...s }) => {
    unique(sectionIds, s.id);
    return [
      touchedSections.has(s.id) ? s : [s.id, s.type, s.mode, s.date],
      items.flatMap((b) => {
        unique(blockIds, b.id);
        if (!touchedSections.has(s.id)) return [];
        return [touchedBlocks.has(b.id) ? b : [b.id, b.type]];
      }),
    ];
  });
  return createHash("sha256")
    .update(JSON.stringify([trip.schemaVersion, trip.startDate, trip.endDate, shape], orderedKeys))
    .digest("hex");
}

export function rememberOperation(
  ctx: AppContext,
  before: TripPlan,
  after: TripPlan,
  version: number,
  ops: Json0Op[],
) {
  // Recording is best effort. An unsupported operation must never turn a
  // successful server acknowledgement into a retryable error.
  try {
    if (
      !Number.isSafeInteger(ctx.userId) ||
      !Number.isSafeInteger(after.id) ||
      before.id !== after.id ||
      !Number.isSafeInteger(version) ||
      !ops.every((op) => op.p[0] === "itinerary" && op.p[1] === "sections")
    )
      return;
    const { ops: inverse } = planRestore(after, before.itinerary.sections);
    if (!inverse.length) return;
    const original = new Map(before.itinerary.sections.map((s) => [s.id, s]));
    const sections: number[] = [],
      blocks: number[] = [];
    for (const section of after.itinerary.sections) {
      const previous = original.get(section.id);
      if (!previous || !isDeepStrictEqual(previous, section)) sections.push(section.id);
      const prior = new Map(previous?.blocks.map((b) => [b.id, b]));
      for (const b of section.blocks) if (!isDeepStrictEqual(prior.get(b.id), b)) blocks.push(b.id);
    }
    const guard = fingerprint(after, sections, blocks);
    fingerprint(before, [], []);
    assertCredentialFree(ctx, inverse, after);
    const id = randomUUID();
    const body = JSON.stringify({
      id,
      user: ctx.userId!,
      trip: after.id,
      version,
      created: Date.now(),
      changes: ops.length,
      inverse,
      sections,
      blocks,
      guard,
    } satisfies RecordData);
    const size = Buffer.byteLength(body);
    if (size > maxBytes) return;
    // Confirm the serialized patch is lossless before offering it for undo.
    if (
      !isDeepStrictEqual(
        applyOp(after, JSON.parse(body).inverse).itinerary.sections,
        before.itinerary.sections,
      )
    )
      return;
    while (records.size >= 100 || bytes + size > maxBytes) forget(records.keys().next().value!);
    records.set(id, {
      body,
      signature: sign(body),
      bytes: size,
      timer: setTimeout(() => forget(id), lifetime).unref(),
    });
    bytes += size;
  } catch {
    // Unsupported shapes and credential-bearing patches are intentionally omitted.
  }
}

function message(text: string, isError = false): ToolResult {
  return { content: [{ type: "text", text }], ...(isError && { isError: true }) };
}
export async function listOperations(ctx: AppContext, input: unknown) {
  try {
    const { trip_key } = listOperationsInputSchema.parse(input);
    const { snapshot, version } = await ctx.tripCache.getEntry(trip_key);
    const operations = [];
    for (const id of records.keys()) {
      const data = read(id, ctx, snapshot, version);
      if (data)
        operations.push({
          operation_id: id,
          created_at: new Date(data.created).toISOString(),
          version: data.version,
          changes: data.changes,
        });
    }
    return message(JSON.stringify({ operations: operations.reverse() }));
  } catch {
    return message("Cannot list operations. Check account and trip access.", true);
  }
}

function checkRestoredNames(current: TripPlan, expected: TripPlan) {
  const heading = (value: string) => value.trim().toLowerCase();
  const prior = new Map(current.itinerary.sections.map((s) => [s.id, heading(s.heading)]));
  const lists = expected.itinerary.sections.filter((s) => s.mode !== "dayPlan");
  for (const list of lists) {
    const name = heading(list.heading);
    if (prior.get(list.id) === name) continue;
    if (
      name === "places" ||
      name === "places to visit" ||
      lists.some((other) => other.id !== list.id && heading(other.heading) === name)
    )
      throw new Error("Restored list name conflicts with another list");
  }
}

export async function undoOperation(ctx: AppContext, input: unknown): Promise<ToolResult> {
  let backupId: string | undefined, concurrentBackup: string | undefined;
  let dispatched = false;
  try {
    const args = undoOperationInputSchema.parse(input);
    return await runWithPreview(ctx, "wanderlog_undo_operation", args, () =>
      submitOp(ctx, args.trip_key, async (entry, submit) => {
        const current = entry.snapshot,
          version = entry.version;
        const data = read(args.operation_id, ctx, current, version);
        if (!data || data.guard !== fingerprint(current, data.sections, data.blocks))
          throw new Error("Unavailable");
        assertCredentialFree(ctx, data.inverse, current);
        assertCredentialFree(ctx, current.itinerary.sections, current);
        const expected = applyOp(current, data.inverse);
        fingerprint(expected, [], []);
        checkRestoredNames(current, expected);
        let reserved: Stored | undefined;
        const saved = await submit(data.inverse, {
          refreshOnVersionChange: true,
          async prepareUndo() {
            backupId = (await saveBackup(ctx, current, version)).backup_id;
            if (
              !read(args.operation_id, ctx, current, version) ||
              entry.version !== version ||
              entry.client.version !== version ||
              !entry.client.isSubscribed
            )
              throw new Error("Changed");
          },
          beforeAttempt() {
            if (reserved) return;
            // Reserve across aliases and retries. Only a definitive rejection
            // by the transport makes this operation safe to preview again.
            if (!read(args.operation_id, ctx, current, version)) throw new Error("Unavailable");
            reserved = records.get(args.operation_id)!;
            reserved.pending = true;
            dispatched = true;
          },
          onConfirmedRejection() {
            dispatched = false;
          },
          async onVersionChange(snapshot) {
            concurrentBackup = (await saveBackup(ctx, snapshot, entry.version)).backup_id;
          },
        }).finally(() => {
          if (dispatched) forget(args.operation_id);
          else if (reserved) reserved.pending = false;
        });
        if (
          concurrentBackup ||
          !isDeepStrictEqual(saved.itinerary.sections, expected.itinerary.sections)
        )
          throw new Error("Unverified");
        return message(
          JSON.stringify({ undone: true, operation_id: data.id, backup_id: backupId }),
        );
      }),
    );
  } catch {
    return message(
      (dispatched
        ? "Undo may have been applied. Inspect the trip and backups before further edits."
        : "Cannot undo. Check the operation, trip, backup access and any later changes. Preview again.") +
        (backupId ? " Safety backup: " + backupId : "") +
        (concurrentBackup ? " Concurrent backup: " + concurrentBackup : ""),
      true,
    );
  }
}

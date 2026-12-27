// Itinerary restore design inspired by shaikhspeare/wanderlog-mcp PR #95 (ad4253f, MIT).
// Account-scoped local storage inspired by ajivatthamaka/wanderlog-mcp (5a43e2e, MIT).
// Both sources carry Copyright (c) 2026 shaikhspeare. See LICENSE.
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import type { Section, TripPlan } from "../types.js";
import { isCustomSection, submitOp } from "./shared.js";

export const backupTripInputSchema = { trip_key: z.string().min(1) };
export const restoreTripInputSchema = {
  ...backupTripInputSchema,
  backup_id: z.uuid().describe("The ID returned by wanderlog_backup_trip."),
  dry_run: z.boolean().optional().describe("Set true to preview without writing."),
  preview_token: z.string().min(1).optional().describe("Use the token from the approved preview."),
  confirm: z
    .literal(true)
    .optional()
    .describe("Set to true only after the user approves replacing the itinerary."),
};

export const backupTripDescription =
  "Save a private local backup of the trip's itinerary sections, including their blocks. " +
  "Returns a backup ID and a path on the server. Keep the file to restore later. " +
  "Budget, journal, trip settings, and attachment files are outside the backup scope.";
export const restoreTripDescription =
  "Replace the itinerary sections of the same trip from a local backup. The trip dates and schema " +
  "version must still match. First call with dry_run: true and show the changes to the user. " +
  "Only after explicit approval call again with preview_token and confirm: true, omitting dry_run. " +
  "If the preview expires, show a fresh preview and ask again. Saves a new " +
  "backup before writing. Ask collaborators to pause editing. If a conflict is reported, inspect " +
  "the trip and any recovery backups before retrying. Budget, journal, and trip settings are outside the restore scope.";

const sectionSchema = z.looseObject({
  id: z.number().int(),
  type: z.string(),
  mode: z.string(),
  heading: z.string(),
  date: z.string().nullish(),
  blocks: z.array(z.looseObject({ id: z.number().int(), type: z.string() })),
});
const snapshotSchema = z.strictObject({
  version: z.literal(1),
  tripId: z.number().int(),
  tripVersion: z.number().int().nonnegative().optional(),
  schemaVersion: z.number().int(),
  startDate: z.string(),
  endDate: z.string(),
  sections: z.array(sectionSchema.refine((s) => s.mode !== "dayPlan" || s.date !== undefined)),
});
const archiveSchema = z.strictObject({ snapshot: snapshotSchema, sha256: z.string() });
type Snapshot = z.infer<typeof snapshotSchema>;

function backupPath(ctx: AppContext, id: string) {
  if (ctx.userId == null || !Number.isSafeInteger(ctx.userId)) {
    throw new WanderlogValidationError("An authenticated account ID is required for trip backups.");
  }
  const dir = resolve(
    ctx.config.backupDir ?? join(homedir(), ".wanderlog-mcp", "backups"),
    String(ctx.userId),
  );
  return { dir, path: join(dir, `${id}.json`) };
}

const sensitiveField =
  /^(?:auth|headers|session)$|authorization|cookie|token|password|passwd|credential|secret|api[_-]?key|session[_-]?(?:id|key)|(?:edit|view|suggest)[_-]?key/i;
const sensitiveText =
  /connect\.sid|WANDERLOG_COOKIE|\b(?:bearer|basic)\s+[a-z\d+/_~.=-]{20,}|(?:authorization|cookie|token|password|passwd|credential|secret|api[ _-]?key)\s*[:=]\s*\S{8,}|:\/\/[^/\s]+:[^/\s]+@|-----BEGIN [A-Z ]*PRIVATE KEY-----/i;

// Keep the archive free of transport state and reject recognizable credentials
// in itinerary content. Refuse the backup rather than silently losing data.
export function assertCredentialFree(ctx: AppContext, value: unknown, trip?: TripPlan) {
  // A full Cookie header can include preferences like lang=en or flag=1.
  // Match the complete header and authentication values, not every preference.
  const secrets = [trip?.key, trip?.editKey, trip?.viewKey, trip?.suggestKey];
  for (const header of [ctx.config.cookieHeader, process.env.WANDERLOG_COOKIE]) {
    if (!header) continue;
    secrets.push(header.trim());
    for (const part of header.split(";")) {
      const match =
        /^(?:connect\.sid|session|sessionid|auth|access_token|refresh_token)=(.+)$/i.exec(
          part.trim(),
        );
      if (match) secrets.push(match[1]);
    }
  }
  for (const secret of [...secrets]) {
    if (!secret) continue;
    try {
      secrets.push(decodeURIComponent(secret));
    } catch {
      // Keep the raw value if it has invalid percent encoding.
    }
  }

  function check(value: unknown): void {
    if (typeof value === "string") {
      if (sensitiveText.test(value) || secrets.some((secret) => secret && value.includes(secret))) {
        throw new WanderlogValidationError(
          "Backup contains possible credentials in itinerary data.",
        );
      }
    } else if (Array.isArray(value)) {
      value.forEach(check);
    } else if (value !== null && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        if (sensitiveField.test(key) || ["__proto__", "constructor", "prototype"].includes(key)) {
          throw new WanderlogValidationError("Backup contains an unsafe itinerary field.");
        }
        check(key);
        check(child);
      }
    }
  }

  check(value);
}

function hash(snapshot: Snapshot) {
  return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}

async function checkBackupDirectory(directory: string) {
  const info = await lstat(directory);
  const uid = process.getuid?.();
  if (!info.isDirectory() || info.isSymbolicLink() || (uid !== undefined && info.uid !== uid)) {
    throw new Error("Unsafe backup directory");
  }
  return info;
}

export async function saveBackup(ctx: AppContext, trip: TripPlan, tripVersion: number) {
  const backupId = randomUUID();
  const { dir, path } = backupPath(ctx, backupId);
  const raw = {
    version: 1,
    tripId: trip.id,
    tripVersion,
    schemaVersion: trip.schemaVersion,
    startDate: trip.startDate,
    endDate: trip.endDate,
    sections: trip.itinerary.sections,
  };
  assertCredentialFree(ctx, raw, trip);
  const parsed = snapshotSchema.safeParse(raw);
  if (!parsed.success)
    throw new WanderlogValidationError("Trip has an unsupported itinerary shape.");
  const snapshot = parsed.data;
  const body = JSON.stringify({ snapshot, sha256: hash(snapshot) });
  try {
    for (const directory of [dirname(dir), dir]) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const info = await checkBackupDirectory(directory);
      if (directory === dir && info.mode & 0o077) await chmod(dir, 0o700);
    }
    await writeFile(path, body, {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
  } catch {
    throw new WanderlogError("Could not save the local trip backup.", "backup_write_failed");
  }
  return { backup_id: backupId, path, sections: snapshot.sections.length };
}

export async function loadBackup(ctx: AppContext, id: string) {
  const parsedId = restoreTripInputSchema.backup_id.safeParse(id);
  if (!parsedId.success) throw new WanderlogValidationError("Invalid backup ID.");
  const { dir, path } = backupPath(ctx, parsedId.data);
  let raw: unknown;
  try {
    await checkBackupDirectory(dirname(dir));
    await checkBackupDirectory(dir);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      const uid = process.getuid?.();
      if (!info.isFile() || (uid !== undefined && info.uid !== uid) || info.mode & 0o022) {
        throw new Error("Unsafe backup file");
      }
      raw = JSON.parse(await file.readFile("utf8")) as unknown;
    } finally {
      await file.close();
    }
  } catch {
    throw new WanderlogValidationError("Could not read the local trip backup.");
  }
  assertCredentialFree(ctx, raw);
  const parsed = archiveSchema.safeParse(raw);
  if (!parsed.success || hash(parsed.data.snapshot) !== parsed.data.sha256) {
    throw new WanderlogValidationError("Backup format or checksum is invalid.");
  }
  return parsed.data.snapshot;
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

export async function backupTrip(ctx: AppContext, args: { trip_key: string }) {
  try {
    const entry = await ctx.tripCache.getEntry(args.trip_key);
    return textResult(JSON.stringify(await saveBackup(ctx, entry.snapshot, entry.version)));
  } catch (err) {
    const message =
      err instanceof WanderlogError ? err.toUserMessage() : "Unexpected backup error.";
    return { ...textResult(message), isError: true };
  }
}

// Process-local signing avoids storing previews or exposing trip content.
// A restart invalidates outstanding previews, so callers must preview again.
const previewKey = randomBytes(32);

// Address existing sections and blocks by identity so JSON0 can transform
// unrelated concurrent inserts and edits independently of this restore.
export function planRestore(
  currentTrip: TripPlan,
  replacement: Pick<Section, "id" | "type" | "blocks">[],
) {
  const previous = currentTrip.itinerary.sections;
  for (const { blocks } of [...previous, ...replacement]) {
    if (new Set(blocks.map((block) => block.id)).size !== blocks.length) {
      throw new WanderlogValidationError("Cannot restore a list with duplicate IDs.");
    }
  }
  const counts = () => ({ added: 0, removed: 0, moved: 0, modified: 0 });
  const changes = {
    sections: counts(),
    blocks: counts(),
    places_added: 0,
    places_removed: 0,
    notes_modified: 0,
    custom_lists_removed: 0,
  };
  function countBlocks(blocks: { type: string }[], action: "added" | "removed") {
    changes.blocks[action] += blocks.length;
    changes[action === "added" ? "places_added" : "places_removed"] += blocks.filter(
      (b) => b.type === "place",
    ).length;
  }
  const ops: Json0Op[] = [];
  type Item = { id: number; type: string };
  function reconcile(path: Json0Op["p"], before: Item[], after: Item[]) {
    const sections = path.length === 2;
    const totals = sections ? changes.sections : changes.blocks;
    const items = [...before];
    const wanted = new Set(after.map((item) => item.id));
    if (
      wanted.size !== after.length ||
      new Set(items.map((item) => item.id)).size !== items.length
    ) {
      throw new WanderlogValidationError("Cannot restore a list with duplicate IDs.");
    }
    for (let i = items.length - 1; i >= 0; i--) {
      if (!wanted.has(items[i]!.id)) {
        if (sections) {
          changes.sections.removed++;
          if (isCustomSection(currentTrip, i)) changes.custom_lists_removed++;
          countBlocks(previous[i]!.blocks, "removed");
        } else countBlocks([items[i]!], "removed");
        ops.push({ p: [...path, i], ld: items[i] });
        items.splice(i, 1);
      }
    }
    after.forEach((target, i) => {
      const index =
        items[i]?.id === target.id ? i : items.findIndex((item) => item.id === target.id);
      const current = items[index];
      const p = [...path, i];
      if (!current) {
        if (sections) {
          changes.sections.added++;
          countBlocks(replacement[i]!.blocks, "added");
        } else countBlocks([target], "added");
        ops.push({ p, li: target });
        items.splice(i, 0, target);
        return;
      }
      if (index !== i) {
        totals.moved++;
        ops.push({ p: [...path, index], lm: i });
        items.splice(index, 1);
        items.splice(i, 0, current);
      }
      let modified = false;
      const oldFields = current as Record<string, unknown>;
      const newFields = target as Record<string, unknown>;
      for (const key of new Set([...Object.keys(current), ...Object.keys(target)])) {
        const od = oldFields[key];
        const oi = newFields[key];
        if (isDeepStrictEqual(od, oi)) continue;
        const field = [...p, key];
        if (key === "blocks" && sections) {
          reconcile(field, (current as Section).blocks, (target as Section).blocks);
        } else {
          modified = true;
          ops.push({ p: field, ...(od !== undefined && { od }), ...(oi !== undefined && { oi }) });
        }
      }
      if (modified) {
        totals.modified++;
        if (!sections && current.type === "note") changes.notes_modified++;
      }
    });
  }
  reconcile(["itinerary", "sections"], previous, replacement);
  return { ops, changes };
}

export async function restoreTrip(
  ctx: AppContext,
  args: {
    trip_key: string;
    backup_id: string;
    confirm?: boolean;
    dry_run?: boolean;
    preview_token?: string;
  },
) {
  let concurrentBackup: Awaited<ReturnType<typeof saveBackup>> | undefined;
  let safetyBackup: Awaited<ReturnType<typeof saveBackup>> | undefined;
  try {
    if (args.dry_run && (args.confirm || args.preview_token)) {
      throw new WanderlogValidationError(
        "Preview with dry_run: true alone, without confirmation or a token.",
      );
    }
    if (!args.dry_run && args.confirm !== true) {
      throw new WanderlogValidationError("Restoring a trip requires explicit confirm: true.");
    }
    if (!args.dry_run && !args.preview_token) {
      throw new WanderlogValidationError(
        "Run dry_run: true and obtain approval before supplying preview_token.",
      );
    }
    const backup = await loadBackup(ctx, args.backup_id);
    const restored = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const current = entry.snapshot;
      if (
        current.id !== backup.tripId ||
        current.schemaVersion !== backup.schemaVersion ||
        current.startDate !== backup.startDate ||
        current.endDate !== backup.endDate
      ) {
        throw new WanderlogValidationError(
          "Backup must match the target trip, dates, and schema version.",
        );
      }
      assertCredentialFree(ctx, backup, current);
      const previous = current.itinerary.sections;
      const replacement: Pick<Section, "id" | "type" | "blocks">[] = backup.sections;
      const version = entry.version;
      if (!entry.client.isSubscribed || entry.client.version !== version) {
        throw new WanderlogValidationError(
          "Trip version is out of sync. Refresh and preview again.",
        );
      }
      const token = createHmac("sha256", previewKey)
        .update(
          JSON.stringify([
            ctx.userId,
            args.trip_key,
            args.backup_id,
            hash(backup),
            version,
            previous,
          ]),
        )
        .digest("hex");
      if (!args.dry_run && args.preview_token !== token) {
        throw new WanderlogValidationError(
          "Restore preview expired or mismatched. Preview again and obtain fresh approval.",
        );
      }
      assertCredentialFree(ctx, current.itinerary.sections, current);
      const { ops, changes } = planRestore(current, replacement);
      if (args.dry_run) {
        return {
          dry_run: true,
          restored: false,
          backup_id: args.backup_id,
          current_version: version,
          backup_version: backup.tripVersion ?? null,
          changes,
          ...(ops.length
            ? {
                preview_token: token,
                message:
                  "Review removals and edits with the user before confirming. Concurrent edits can still be overwritten.",
              }
            : { message: "The trip already matches this backup." }),
        };
      }
      if (!ops.length) return false;
      safetyBackup = await saveBackup(ctx, current, version);
      if (
        entry.version !== version ||
        entry.client.version !== version ||
        !entry.client.isSubscribed
      ) {
        throw new WanderlogValidationError(
          "Trip changed while saving the safety backup. Review it before retrying.",
        );
      }
      let versionChanged = false;
      const saved = await submit(ops, {
        refreshOnVersionChange: true,
        // The old cache includes remote ops received before our ack, without
        // our own restore. Preserve it even if the subsequent refresh fails.
        async onVersionChange(snapshot) {
          versionChanged = true;
          if (isDeepStrictEqual(snapshot.itinerary.sections, previous)) return;
          try {
            concurrentBackup = await saveBackup(ctx, snapshot, entry.version);
          } catch {
            throw new WanderlogError(
              "Concurrent changes could not be backed up. The restore may have been applied. Inspect the trip before retrying.",
              "write_saved_unverified",
            );
          }
        },
      });
      if (versionChanged) {
        throw new WanderlogError(
          "The restore was acknowledged during a version conflict. Inspect the trip before retrying. The safety backup may lack concurrent changes.",
          "write_saved_unverified",
        );
      }
      if (!isDeepStrictEqual(saved.itinerary.sections, replacement)) {
        throw new WanderlogError(
          "The write was acknowledged but the restored sections could not be verified. Inspect the trip before retrying.",
          "write_saved_unverified",
        );
      }
      return true;
    });
    if (typeof restored === "object") return textResult(JSON.stringify(restored));
    return textResult(
      JSON.stringify({
        restored,
        backup_id: args.backup_id,
        safety_backup: safetyBackup,
        ...(restored ? {} : { message: "The trip already matches this backup." }),
      }),
    );
  } catch (err) {
    const message =
      err instanceof WanderlogError ? err.toUserMessage() : "Unexpected restore error.";
    const recovery = safetyBackup ? `\nSafety backup: ${JSON.stringify(safetyBackup)}` : "";
    const conflict = concurrentBackup
      ? `\nConcurrent changes backup: ${JSON.stringify(concurrentBackup)}`
      : "";
    return { ...textResult(message + recovery + conflict), isError: true };
  }
}

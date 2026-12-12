// Itinerary restore design inspired by shaikhspeare/wanderlog-mcp PR #95 (ad4253f, MIT).
// Account-scoped local storage inspired by ajivatthamaka/wanderlog-mcp (5a43e2e, MIT).
// Both sources carry Copyright (c) 2026 shaikhspeare. See LICENSE.
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { Section, TripPlan } from "../types.js";
import { submitOp } from "./shared.js";

export const backupTripInputSchema = { trip_key: z.string().min(1) };
export const restoreTripInputSchema = {
  ...backupTripInputSchema,
  backup_id: z.uuid().describe("The ID returned by wanderlog_backup_trip."),
  confirm: z
    .literal(true)
    .describe("Set to true only after the user approves replacing the itinerary."),
};

export const backupTripDescription =
  "Save a private local backup of the trip's itinerary sections, including their blocks. " +
  "Returns a backup ID and a path on the server. Keep the file to restore later. " +
  "Budget, journal, trip settings, and attachment files are outside the backup scope.";
export const restoreTripDescription =
  "Replace the itinerary sections of the same trip from a local backup. The trip dates and schema " +
  "version must still match. Requires the user's explicit approval and confirm: true. Saves a new " +
  "backup before writing. Budget, journal, and trip settings are outside the restore scope.";

const sectionSchema = z.looseObject({
  id: z.number().int(),
  type: z.string(),
  mode: z.string(),
  heading: z.string(),
  date: z.string().nullable(),
  blocks: z.array(z.looseObject({ id: z.number().int(), type: z.string() })),
});
const snapshotSchema = z.strictObject({
  version: z.literal(1),
  tripId: z.number().int(),
  schemaVersion: z.number().int(),
  startDate: z.string(),
  endDate: z.string(),
  sections: z.array(sectionSchema),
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
  /connect\.sid|WANDERLOG_COOKIE|\b(?:bearer|basic)\s+[a-z\d+/_-]{8,}|(?:authorization|cookie|token|password|passwd|credential|secret|api[_-]?key)\s*[:=]|:\/\/[^/\s]+:[^/\s]+@/i;

// Keep the archive free of transport state and reject recognizable credentials
// in itinerary content. Refuse the backup rather than silently losing data.
function assertCredentialFree(ctx: AppContext, value: unknown, trip?: TripPlan) {
  const cookieValues = [ctx.config.cookieHeader, process.env.WANDERLOG_COOKIE ?? ""]
    .flatMap((cookie) => [
      cookie,
      ...cookie.split(";").map((part) => part.trim().replace(/^[^=]+=/, "")),
    ])
    .filter(Boolean);

  const secrets = [...cookieValues, trip?.editKey, trip?.viewKey, trip?.suggestKey].filter(Boolean);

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

async function saveBackup(ctx: AppContext, trip: TripPlan) {
  const backupId = randomUUID();
  const { dir, path } = backupPath(ctx, backupId);
  const raw = {
    version: 1,
    tripId: trip.id,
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
    await mkdir(dir, { recursive: true, mode: 0o700 });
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

async function loadBackup(ctx: AppContext, id: string) {
  const parsedId = restoreTripInputSchema.backup_id.safeParse(id);
  if (!parsedId.success) throw new WanderlogValidationError("Invalid backup ID.");
  const { path } = backupPath(ctx, parsedId.data);
  let raw: unknown;
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw new Error("Expected a regular file");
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
    const trip = await ctx.tripCache.get(args.trip_key);
    return textResult(JSON.stringify(await saveBackup(ctx, trip)));
  } catch (err) {
    const message =
      err instanceof WanderlogError ? err.toUserMessage() : "Unexpected backup error.";
    return { ...textResult(message), isError: true };
  }
}

export async function restoreTrip(
  ctx: AppContext,
  args: { trip_key: string; backup_id: string; confirm?: boolean },
) {
  let safetyBackup: Awaited<ReturnType<typeof saveBackup>> | undefined;
  try {
    if (args.confirm !== true) {
      throw new WanderlogValidationError("Restoring a trip requires explicit confirm: true.");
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
      const previous = current.itinerary.sections;
      const replacement: Section[] = backup.sections;
      if (isDeepStrictEqual(previous, replacement)) return false;

      const version = entry.version;
      safetyBackup = await saveBackup(ctx, current);
      if (
        entry.version !== version ||
        entry.client.version !== version ||
        !entry.client.isSubscribed
      ) {
        throw new WanderlogValidationError(
          "Trip changed while saving the safety backup. Review it before retrying.",
        );
      }
      const saved = await submit(
        [{ p: ["itinerary", "sections"], od: previous, oi: replacement }],
        { refreshOnVersionChange: true },
      );
      if (!isDeepStrictEqual(saved.itinerary.sections, replacement)) {
        throw new WanderlogError(
          "The write was acknowledged but the restored sections could not be verified. Inspect the trip before retrying.",
          "write_saved_unverified",
        );
      }
      return true;
    });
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
    return { ...textResult(message + recovery), isError: true };
  }
}

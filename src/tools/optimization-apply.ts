import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError } from "../errors.js";
import {
  approvalSnapshot,
  optimizationDigest,
  optimizationDocument,
  staleOptimization,
  takeOptimizationApproval,
} from "./optimization-approval.js";
import { rememberOperation } from "./operations.js";
import { planOptimizationOps } from "./optimization-ops.js";
import { optimizeItineraryInputSchema, planItineraryOptimization } from "./optimize-itinerary.js";
import { requireUserId, submitOp } from "./shared.js";
import { saveBackup } from "./trip-backup.js";

export const applyOptimizationInputSchema = optimizeItineraryInputSchema.extend({
  approval_token: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .describe("Single-use token from the exact proposal the user approved."),
});

export const applyOptimizationDescription =
  "Apply only after the user approves the exact itinerary proposal. Send the same input and its single-use approval token. The server checks the current snapshot, saves a local backup and submits one targeted edit. An edit arriving during submission can still be accepted by Wanderlog. If verification is uncertain, read the trip before any new preview or retry.";

function response(content: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(content) }],
    ...(isError ? { isError } : {}),
  };
}

export async function applyItineraryOptimization(
  ctx: AppContext,
  raw: z.input<typeof applyOptimizationInputSchema>,
) {
  let backupId: string | undefined;
  let concurrentBackupId: string | undefined;
  let concurrentBackupFailed = false;
  let attempted = false;
  let stale = false;
  let rejected = false;
  try {
    const { approval_token, ...input } = applyOptimizationInputSchema.parse(raw);
    const user = requireUserId(ctx);
    const intent = optimizationDigest([user, input]);
    const key = input.trip_key;

    await submitOp(ctx, key, async (entry, submit) => {
      const approval = takeOptimizationApproval(approval_token, intent);
      const before = entry.snapshot;
      const version = entry.version;
      const client = entry.client;
      function assertCurrent() {
        const live = ctx.tripCache.peekSubscribed(key);
        if (
          live?.client !== client ||
          approval.expires <= Date.now() ||
          ctx.userId !== user ||
          entry.client !== client ||
          !client.isSubscribed ||
          client.version !== version ||
          entry.version !== version ||
          approval.snapshot !== approvalSnapshot(entry)
        ) {
          stale = true;
          staleOptimization();
        }
      }
      assertCurrent();
      const resolved = await planItineraryOptimization(ctx, before, input);
      if (resolved.unchecked) {
        stale = true;
        staleOptimization();
      }
      const { ops, expected } = planOptimizationOps(before, resolved);
      if (!ops.length || approval.plan !== optimizationDigest(ops)) {
        stale = true;
        staleOptimization();
      }
      assertCurrent();
      const backup = await saveBackup(ctx, before, version);
      backupId = backup.backup_id;

      const [remote, account] = await Promise.all([ctx.rest.getTrip(key), ctx.rest.getUser()]);
      if (
        account.id !== user ||
        remote.key !== key ||
        optimizationDigest(optimizationDocument(remote)) !==
          optimizationDigest(optimizationDocument(before))
      ) {
        stale = true;
        staleOptimization();
      }
      assertCurrent();
      let transformed = false;
      const saved = await submit(ops, {
        refreshOnVersionChange: true,
        retryOnRateLimit: false,
        deferHistory: true,
        beforeAttempt() {
          assertCurrent();
          attempted = true;
        },
        onConfirmedRejection() {
          rejected = true;
        },
        async onVersionChange(snapshot) {
          transformed = true;
          // A cross-day insert carries the approved payload. Preserve newly
          // received edits to the original block before refetching the result.
          if (isDeepStrictEqual(snapshot.itinerary.sections, before.itinerary.sections)) return;
          try {
            concurrentBackupId = (await saveBackup(ctx, snapshot, entry.version)).backup_id;
          } catch {
            concurrentBackupFailed = true;
          }
        },
      });
      let verificationClient = entry.client;
      try {
        const expectedDigest = optimizationDigest(optimizationDocument(expected));
        const persisted = await ctx.rest.getTrip(key);
        ctx.tripCache.invalidate(key, entry.client);
        const fresh = await ctx.tripCache.getEntry(key);
        verificationClient = fresh.client;
        if (
          transformed ||
          fresh.version !== version + 1 ||
          [saved, persisted, fresh.snapshot].some(
            (trip) => optimizationDigest(optimizationDocument(trip)) !== expectedDigest,
          )
        ) {
          throw new WanderlogError(
            "The saved itinerary could not be verified.",
            "write_saved_unverified",
          );
        }
        rememberOperation(ctx, before, saved, fresh.version, ops);
      } catch (error) {
        ctx.tripCache.invalidate(key, verificationClient);
        throw error;
      }
    });
    return response({ status: "applied", backup_id: backupId });
  } catch (error) {
    const backup = backupId ? { backup_id: backupId } : {};
    if (attempted && !rejected) {
      return response(
        {
          status: "unverified",
          ...backup,
          ...(concurrentBackupId ? { concurrent_backup_id: concurrentBackupId } : {}),
          ...(concurrentBackupFailed ? { concurrent_backup_failed: true } : {}),
          message:
            "Wanderlog may have saved the changes. Read the trip before retrying or restoring the backup.",
        },
        true,
      );
    }
    if (rejected) {
      const code = error instanceof WanderlogError ? error.code : undefined;
      let writeOutcome: "not_sent" | "rejected" | undefined;
      if (code === "ws_not_open") writeOutcome = "not_sent";
      if (code === "ws_op_rejected" || code === "rate_limited") writeOutcome = "rejected";
      return response(
        {
          status: "rejected",
          ...backup,
          message:
            writeOutcome === "not_sent"
              ? "The WebSocket closed before sending the update. Read the trip and preview again."
              : "Wanderlog rejected the update. Read the trip and preview again.",
          write_outcome: writeOutcome,
        },
        true,
      );
    }
    if (stale || (error instanceof WanderlogError && error.code === "validation")) {
      return response(
        {
          status: "stale",
          ...backup,
          message:
            "The approval expired, the trip changed, or the proposal could not be applied. Preview again.",
        },
        true,
      );
    }
    return response(
      {
        status: "preflight_failed",
        ...backup,
        message: "The account, trip, or safety backup could not be verified. No update was sent.",
      },
      true,
    );
  }
}

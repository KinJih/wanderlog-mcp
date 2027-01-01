import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { loadConfig } from "../../src/config.ts";
import { WanderlogError } from "../../src/errors.ts";
import { buildServer } from "../../src/server.ts";
import { saveBackup } from "../../src/tools/trip-backup.ts";
import { bookingTrip, mockBookingContext, place } from "./helpers/booking-fixtures.ts";

const { backupId } = vi.hoisted(() => ({
  backupId: "00000000-0000-4000-8000-000000000001" as const,
}));

vi.mock(import("../../src/tools/trip-backup.ts"), async (original) => ({
  ...(await original()),
  saveBackup: vi.fn(async () => ({ backup_id: backupId, path: "test-backup", sections: 1 })),
}));

let nextTripId = 10000;
async function propose(bounds?: { earliest?: string; latest?: string }) {
  const trip = bookingTrip({
    type: "normal",
    blocks: [{ id: 100, type: "place", place: place("Park") }],
  });
  trip.id = nextTripId++;
  Object.assign(trip.itinerary.sections[0]!, { mode: "dayPlan", date: "2025-11-13" });
  const { ctx, entry, client, cache, submit } = mockBookingContext(trip);
  const getTrip = vi.fn(async () => structuredClone(entry.snapshot));
  const getUser = vi.fn(async () => ({ id: ctx.userId }));
  Object.assign(ctx.rest, { getTrip, getUser });
  Object.assign(ctx.tripCache, { peekSubscribed: vi.fn(() => entry) });
  const input = {
    trip_key: trip.key,
    days: [{ day: "day 1", start: "09:00", end: "21:00" }],
    ...(bounds && { stops: [{ place: "Park", ...bounds }] }),
  };
  ctx.authenticated = true;
  ctx.config = loadConfig({
    WANDERLOG_COOKIE: "s%3Afake",
    WANDERLOG_ENABLE_OPTIMIZATION: "1",
  });
  const server = buildServer(ctx);
  const mcp = new Client({ name: "optimization-contract-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  onTestFinished(async () => {
    await mcp.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);

  async function call(name: string, args: Record<string, unknown>) {
    const result = await mcp.callTool({ name, arguments: args });
    const content = result.content;
    expect(content).toMatchObject([{ type: "text", text: expect.any(String) }]);
    const [block] = content as [{ text: string }];
    return { isError: result.isError, body: JSON.parse(block.text) as unknown };
  }

  const preview = await call("wanderlog_optimize_itinerary", input);
  expect(preview.isError).toBeUndefined();
  const { approval_token } = preview.body as { approval_token: string };
  expect(typeof approval_token === "string").toBe(true);
  expect(submit).not.toHaveBeenCalled();
  const args = { ...input, approval_token };
  async function apply(override: Partial<typeof args> = {}) {
    const response = await call("wanderlog_apply_itinerary_optimization", { ...args, ...override });
    return {
      isError: response.isError,
      body: response.body as {
        status: string;
        backup_id?: string;
        message?: string;
      },
    };
  }
  async function history() {
    const result = await call("wanderlog_list_operations", { trip_key: trip.key });
    expect(result.isError).toBeUndefined();
    return (result.body as { operations: unknown[] }).operations;
  }
  return { history, apply, ctx, client, entry, cache, submit, getTrip, getUser };
}

describe("optimization approval and write safety", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it.each([{ earliest: "08:30" }, { latest: "10:30" }])(
    "binds approval to the exact window even when edits are unchanged (%j)",
    async (change) => {
      const bounds = { earliest: "08:00", latest: "11:00" };
      const { apply, submit } = await propose(bounds);
      const result = await apply({ stops: [{ place: "Park", ...bounds, ...change }] });
      expect(result.body.status).toBe("stale");
      expect(submit).not.toHaveBeenCalled();
    },
  );

  it("reports applied only after verifying the saved write via REST and a fresh subscription", async () => {
    const { history, apply, entry, cache, submit, getTrip } = await propose();
    cache.getEntry.mockResolvedValueOnce(entry).mockImplementationOnce(async () => ({
      ...entry,
      snapshot: structuredClone(entry.snapshot),
    }));

    expect(await apply()).toEqual({
      isError: undefined,
      body: { status: "applied", backup_id: backupId },
    });
    expect(getTrip).toHaveBeenCalledTimes(2);
    expect(cache.invalidate).toHaveBeenCalledWith(entry.snapshot.key, entry.client);
    expect(cache.getEntry).toHaveBeenCalledTimes(2); // apply and verification
    expect(submit).toHaveBeenCalledOnce();
    expect(await history()).toHaveLength(1);
    expect(await apply()).toMatchObject({ isError: true, body: { status: "stale" } });
    expect(submit).toHaveBeenCalledOnce();
  });

  it("reports a backup failure before sending without exposing the underlying error", async () => {
    const { apply, submit } = await propose();
    vi.mocked(saveBackup).mockRejectedValueOnce(new Error("Sensitive filesystem error"));
    expect(await apply()).toEqual({
      isError: true,
      body: {
        status: "preflight_failed",
        message: "The account, trip, or safety backup could not be verified. No update was sent.",
      },
    });
    expect(submit).not.toHaveBeenCalled();
  });

  it("invalidates the acknowledged local result if REST verification fails", async () => {
    const { history, apply, entry, cache, submit, getTrip } = await propose();
    getTrip
      .mockResolvedValueOnce(structuredClone(entry.snapshot))
      .mockRejectedValueOnce(new Error("private endpoint and credentials"));
    const result = await apply();
    expect(result).toMatchObject({
      isError: true,
      body: { status: "unverified", backup_id: backupId },
    });
    expect(JSON.stringify(result)).not.toContain("private endpoint");
    expect(await history()).toEqual([]);
    expect(cache.invalidate).toHaveBeenCalledWith(entry.snapshot.key, entry.client);
    expect(await apply()).toMatchObject({ isError: true, body: { status: "stale" } });
    expect(submit).toHaveBeenCalledOnce();
  });

  it("does not record undo when the new subscription disagrees", async () => {
    const { history, apply, entry, cache } = await propose();
    const staleSnapshot = structuredClone(entry.snapshot);
    cache.getEntry.mockResolvedValueOnce(entry).mockImplementationOnce(async () => ({
      ...entry,
      snapshot: staleSnapshot,
    }));
    expect(await apply()).toMatchObject({ isError: true, body: { status: "unverified" } });
    expect(await history()).toEqual([]);
  });

  it.each([
    ["ws_not_open", "not_sent"],
    ["ws_op_rejected", "rejected"],
    ["rate_limited", "rejected"],
  ])(
    "reports %s as %s while preserving the legacy rejection response",
    async (code, writeOutcome) => {
      const { apply, submit } = await propose();
      submit.mockRejectedValueOnce(new WanderlogError("Private transport details", code));
      expect(await apply()).toEqual({
        isError: true,
        body: {
          status: "rejected",
          backup_id: backupId,
          message:
            writeOutcome === "not_sent"
              ? "The WebSocket closed before sending the update. Read the trip and preview again."
              : "Wanderlog rejected the update. Read the trip and preview again.",
          write_outcome: writeOutcome,
        },
      });
      expect(await apply()).toMatchObject({ isError: true, body: { status: "stale" } });
      expect(submit).toHaveBeenCalledOnce();
    },
  );

  it("preserves an unverified result if the verification subscription cannot send", async () => {
    const { apply, entry, cache, submit } = await propose();
    cache.getEntry
      .mockResolvedValueOnce(entry)
      .mockRejectedValueOnce(new WanderlogError("Cannot send subscription frame", "ws_not_open"));

    expect(await apply()).toEqual({
      isError: true,
      body: {
        status: "unverified",
        backup_id: backupId,
        message:
          "Wanderlog may have saved the changes. Read the trip before retrying or restoring the backup.",
      },
    });
    expect(submit).toHaveBeenCalledOnce();
  });

  it("saves concurrent edits observed during a submitted optimization", async () => {
    const { apply, client, entry, cache, submit } = await propose();
    submit.mockImplementationOnce(async () => {
      entry.snapshot = structuredClone(entry.snapshot);
      entry.snapshot.itinerary.sections[0]!.heading = "Concurrent change";
      entry.version += 1;
      client.version += 2;
    });
    expect(await apply()).toMatchObject({
      isError: true,
      body: { status: "unverified", concurrent_backup_id: backupId },
    });
    expect(saveBackup).toHaveBeenCalledTimes(2);
    expect(vi.mocked(saveBackup).mock.calls[1]?.[1].itinerary.sections[0]?.heading).toBe(
      "Concurrent change",
    );
    expect(cache.invalidate).toHaveBeenCalled();
  });

  it("rejects approval at its expiration time without backing up or submitting", async () => {
    vi.useFakeTimers();
    const { apply, submit } = await propose();
    vi.setSystemTime(Date.now() + 600_000);
    expect(await apply()).toMatchObject({ isError: true, body: { status: "stale" } });
    expect(saveBackup).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it("binds the approved proposal to the input and account", async () => {
    const { apply, ctx, submit } = await propose();
    expect(await apply({ days: [{ day: "day 1", start: "10:00", end: "21:00" }] })).toMatchObject({
      isError: true,
      body: { status: "stale" },
    });
    ctx.userId = 2;
    expect(await apply()).toMatchObject({ isError: true, body: { status: "stale" } });
    expect(saveBackup).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it("rejects a different version even when the snapshot content is unchanged", async () => {
    const { apply, client, entry, submit } = await propose();
    client.version += 1;
    entry.version += 1;
    expect(await apply()).toMatchObject({ isError: true, body: { status: "stale" } });
    expect(saveBackup).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it("rejects changed snapshot content at the same version", async () => {
    const { apply, entry, submit } = await propose();
    entry.snapshot.itinerary.sections[0]!.heading = "Edited day";
    expect(await apply()).toMatchObject({ isError: true, body: { status: "stale" } });
    expect(saveBackup).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it("detects an unapplied WebSocket change in the last REST read", async () => {
    const { apply, entry, getTrip, submit } = await propose();
    const remote = structuredClone(entry.snapshot);
    remote.itinerary.sections[0]!.heading = "Remotely edited day";
    getTrip.mockResolvedValueOnce(remote);
    expect(await apply()).toMatchObject({
      isError: true,
      body: { status: "stale", backup_id: backupId },
    });
    expect(saveBackup).toHaveBeenCalledOnce();
    expect(getTrip).toHaveBeenCalledOnce();
    expect(submit).not.toHaveBeenCalled();
  });

  it("cancels before submission when the live snapshot advances during the final REST check", async () => {
    const { apply, client, entry, getTrip, submit } = await propose();
    getTrip.mockImplementationOnce(async () => {
      const before = structuredClone(entry.snapshot);
      entry.snapshot = structuredClone(before);
      entry.snapshot.itinerary.sections[0]!.heading = "Live edit during REST read";
      entry.version += 1;
      client.version += 1;
      return before;
    });

    expect(await apply()).toMatchObject({
      isError: true,
      body: { status: "stale", backup_id: backupId },
    });
    expect(saveBackup).toHaveBeenCalledOnce();
    expect(submit).not.toHaveBeenCalled();
    expect(await apply()).toMatchObject({ isError: true, body: { status: "stale" } });
    expect(submit).not.toHaveBeenCalled();
  });

  it("detects when the server account changed before the send", async () => {
    const { apply, getUser, submit } = await propose();
    getUser.mockResolvedValueOnce({ id: 2 });
    expect(await apply()).toMatchObject({ isError: true, body: { status: "stale" } });
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(["submit_timeout", "ws_rejected"])(
    "reports ambiguous %s as unverified and consumes the token",
    async (code) => {
      const { apply, submit, cache } = await propose();
      submit.mockRejectedValueOnce(new WanderlogError("Sensitive debug data", code));
      expect(await apply()).toEqual({
        isError: true,
        body: {
          status: "unverified",
          backup_id: backupId,
          message:
            "Wanderlog may have saved the changes. Read the trip before retrying or restoring the backup.",
        },
      });
      expect(cache.invalidate).toHaveBeenCalledOnce();
      expect(await apply()).toMatchObject({ isError: true, body: { status: "stale" } });
      expect(submit).toHaveBeenCalledOnce();
    },
  );
});

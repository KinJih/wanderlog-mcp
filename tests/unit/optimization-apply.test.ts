import { afterEach, describe, expect, it, vi } from "vitest";
import { WanderlogError } from "../../src/errors.ts";
import { applyItineraryOptimization } from "../../src/tools/optimization-apply.ts";
import { optimizeItinerary } from "../../src/tools/optimize-itinerary.ts";
import { saveBackup } from "../../src/tools/trip-backup.ts";
import { bookingTrip, mockBookingContext, place } from "./helpers/booking-fixtures.ts";

vi.mock(import("../../src/tools/trip-backup.ts"), async (original) => ({
  ...(await original()),
  saveBackup: vi.fn(async () => ({ backup_id: "test-backup", path: "test-backup", sections: 1 })),
}));

async function propose() {
  const trip = bookingTrip({
    type: "normal",
    blocks: [{ id: 100, type: "place", place: place("Park") }],
  });
  Object.assign(trip.itinerary.sections[0]!, { mode: "dayPlan", date: "2025-11-13" });
  const { ctx, entry, client, cache, submit } = mockBookingContext(trip);
  const getTrip = vi.fn(async () => structuredClone(entry.snapshot));
  const getUser = vi.fn(async () => ({ id: ctx.userId }));
  Object.assign(ctx.rest, { getTrip, getUser });
  Object.assign(ctx.tripCache, { peekSubscribed: vi.fn(() => entry) });
  const input = { trip_key: trip.key, days: [{ day: "day 1", start: "09:00", end: "21:00" }] };
  const preview = await optimizeItinerary(ctx, input);
  const { approval_token } = JSON.parse(preview.content[0]!.text) as { approval_token: string };
  expect(typeof approval_token === "string").toBe(true);
  expect(submit).not.toHaveBeenCalled();
  const args = { ...input, approval_token };
  async function apply(override: Partial<typeof args> = {}) {
    const response = await applyItineraryOptimization(ctx, { ...args, ...override });
    return {
      isError: response.isError,
      body: JSON.parse(response.content[0]!.text) as {
        status: string;
        backup_id?: string;
        message?: string;
      },
    };
  }
  return { apply, ctx, client, entry, cache, submit, getTrip, getUser };
}

describe("optimization approval and write safety", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("invalidates the acknowledged local result if REST verification fails", async () => {
    const { apply, entry, cache, submit, getTrip } = await propose();
    getTrip
      .mockResolvedValueOnce(structuredClone(entry.snapshot))
      .mockRejectedValueOnce(new Error("private endpoint and credentials"));
    const result = await apply();
    expect(result).toMatchObject({
      isError: true,
      body: { status: "unverified", backup_id: "test-backup" },
    });
    expect(JSON.stringify(result)).not.toContain("private endpoint");
    expect(cache.invalidate).toHaveBeenCalledWith(entry.snapshot.key, entry.client);
    expect(await apply()).toMatchObject({ isError: true, body: { status: "stale" } });
    expect(submit).toHaveBeenCalledOnce();
  });

  it("does not retry after a confirmed rate limit", async () => {
    const { apply, submit } = await propose();
    submit.mockRejectedValueOnce(new WanderlogError("Rate limit", "rate_limited"));
    expect(await apply()).toMatchObject({ isError: true, body: { status: "rejected" } });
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
      body: { status: "unverified", concurrent_backup_id: "test-backup" },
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
      body: { status: "stale", backup_id: "test-backup" },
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
      body: { status: "stale", backup_id: "test-backup" },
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

  it("reports an ambiguous transport failure as unverified and consumes the token", async () => {
    const { apply, submit, cache } = await propose();
    submit.mockRejectedValueOnce(new WanderlogError("Sensitive debug data", "submit_timeout"));
    expect(await apply()).toEqual({
      isError: true,
      body: {
        status: "unverified",
        backup_id: "test-backup",
        message:
          "Wanderlog may have saved the changes. Read the trip before retrying or restoring the backup.",
      },
    });
    expect(cache.invalidate).toHaveBeenCalledOnce();
    expect(await apply()).toMatchObject({ isError: true, body: { status: "stale" } });
    expect(submit).toHaveBeenCalledOnce();
  });
});

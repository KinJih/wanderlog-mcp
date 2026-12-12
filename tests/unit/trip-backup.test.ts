import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { backupTrip, restoreTrip } from "../../src/tools/trip-backup.ts";
import { mixedBlocksTrip } from "../fixtures/mixed-blocks-trip.ts";
import { mockBookingContext } from "./helpers/booking-fixtures.ts";

const trip_key = "mock-trip";
let backupDir: string;

beforeEach(async () => {
  backupDir = await mkdtemp(join(tmpdir(), "wanderlog-backup-"));
});

afterEach(async () => {
  await rm(backupDir, { recursive: true, force: true });
});

function setup() {
  const mock = mockBookingContext({
    ...mixedBlocksTrip,
    editKey: "private-edit-key",
    viewKey: "private-view-key",
    suggestKey: "private-suggest-key",
  });
  mock.ctx.config = {
    backupDir,
    cookieHeader: "connect.sid=s%3Amock-session; other=mock-secret",
    baseUrl: "https://example.invalid",
    wsBaseUrl: "wss://example.invalid",
    userAgent: "mock",
  };
  return mock;
}

type Summary = { backup_id: string; path: string; sections: number };

async function createBackup(ctx: ReturnType<typeof setup>["ctx"]) {
  const result = await backupTrip(ctx, { trip_key });
  expect(result.isError).toBeUndefined();
  return JSON.parse(result.content[0]!.text) as Summary;
}

it("stores a private itinerary-only archive without submitting a write", async () => {
  const { ctx, submit } = setup();
  const backup = await createBackup(ctx);
  const archive = await readFile(backup.path, "utf8");
  expect(archive).not.toMatch(
    /private-(edit|view|suggest)-key|mock-session|mock-secret|connect\.sid/,
  );
  expect(JSON.parse(archive).snapshot.sections).toEqual(mixedBlocksTrip.itinerary.sections);
  expect((await stat(backup.path)).mode & 0o777).toBe(0o600);
  expect(submit).not.toHaveBeenCalled();
});

it.each([
  { access_token: "unrecognized-secret" },
  { text: { ops: [{ insert: "Copied mock-session: s%3Amock-session" }] } },
])("rejects credential-bearing itinerary data before creating a file", async (extra) => {
  const { ctx, entry } = setup();
  Object.assign(entry.snapshot.itinerary.sections[0]!, extra);
  const result = await backupTrip(ctx, { trip_key });
  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).not.toContain("unrecognized-secret");
  expect(await readdir(backupDir)).toEqual([]);
});

it.each([undefined, false])("requires explicit confirmation (%s)", async (confirm) => {
  const { ctx, cache, submit } = setup();
  const result = await restoreTrip(ctx, { trip_key, backup_id: "unused", confirm });
  expect(result).toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining("confirm: true") }],
  });
  expect(cache.getEntry).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
});

it("persists the changed itinerary before restoring sections via one ShareDB submit", async () => {
  const { ctx, entry, client, submit } = setup();
  const { backup_id, path } = await createBackup(ctx);
  entry.snapshot.itinerary.sections[0]!.heading = "Changed after backup";
  entry.snapshot.itinerary.journal = { summary: "Keep this journal" };
  const current = structuredClone(entry.snapshot.itinerary.sections);
  submit.mockImplementationOnce(async (ops) => {
    const files = await readdir(dirname(path));
    const safetyFile = files.find((file) => file !== `${backup_id}.json`)!;
    const safety = JSON.parse(await readFile(join(dirname(path), safetyFile), "utf8"));
    expect(safety.snapshot.sections).toEqual(current);
    expect(ops).toEqual([
      { p: ["itinerary", "sections"], od: current, oi: mixedBlocksTrip.itinerary.sections },
    ]);
    client.version += 1;
  });

  const restored = await restoreTrip(ctx, { trip_key, backup_id, confirm: true });

  expect(restored.isError).toBeUndefined();
  const response = JSON.parse(restored.content[0]!.text) as {
    restored: boolean;
    safety_backup: Summary;
  };
  expect(response.restored).toBe(true);
  expect(response.safety_backup.backup_id).not.toBe(backup_id);
  expect((await stat(response.safety_backup.path)).isFile()).toBe(true);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(entry.snapshot.itinerary).toEqual({
    sections: mixedBlocksTrip.itinerary.sections,
    journal: { summary: "Keep this journal" },
  });
});

it.each([
  "other trip",
  "changed dates",
  "changed account",
  "tampered backup",
  "unsafe current state",
  "stale version",
])("refuses to submit for %s", async (problem) => {
  const { ctx, entry, client, submit } = setup();
  const { backup_id, path } = await createBackup(ctx);
  entry.snapshot.itinerary.sections[0]!.heading = "Changed after backup";
  switch (problem) {
    case "other trip":
      entry.snapshot.id += 1;
      break;
    case "changed dates":
      entry.snapshot.endDate = "2025-11-16";
      break;
    case "changed account":
      ctx.userId = 2;
      break;
    case "tampered backup":
      await writeFile(
        path,
        (await readFile(path, "utf8")).replace('"heading":"Notes"', '"heading":"Tampered"'),
      );
      break;
    case "unsafe current state":
      Object.assign(entry.snapshot.itinerary.sections[0]!, {
        headers: { Authorization: "Bearer private" },
      });
      break;
    case "stale version":
      client.version += 1;
      break;
  }
  const result = await restoreTrip(ctx, { trip_key, backup_id, confirm: true });
  expect(result.isError).toBe(true);
  expect(submit).not.toHaveBeenCalled();
});

it("reports the safety backup when Wanderlog rejects a write", async () => {
  const { ctx, entry, submit } = setup();
  const { backup_id } = await createBackup(ctx);
  entry.snapshot.itinerary.sections[0]!.heading = "Changed after backup";
  submit.mockRejectedValueOnce(new Error("simulated transport failure"));

  const result = await restoreTrip(ctx, { trip_key, backup_id, confirm: true });

  expect(result.isError).toBe(true);
  const response = result.content[0]!.text.split("\nSafety backup: ")[1]!;
  const { path } = JSON.parse(response) as Summary;
  expect((await stat(path)).isFile()).toBe(true);
});

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { diffBackup } from "../../src/tools/diff-backup.ts";
import { saveBackup } from "../../src/tools/trip-backup.ts";
import { mixedBlocksTrip } from "../fixtures/mixed-blocks-trip.ts";
import { mockBookingContext } from "./helpers/booking-fixtures.ts";

let backupDir: string;
beforeEach(async () => {
  backupDir = await mkdtemp(join(tmpdir(), "wanderlog-diff-"));
});
afterEach(async () => {
  await rm(backupDir, { recursive: true, force: true });
});
async function setup() {
  const mock = mockBookingContext(mixedBlocksTrip);
  const {
    ctx,
    entry: { snapshot },
  } = mock;
  ctx.config = {
    backupDir,
    cookieHeader: "connect.sid=not-for-display",
    baseUrl: "https://example.invalid",
    wsBaseUrl: "wss://example.invalid",
    userAgent: "mock",
  };
  const { backup_id, path } = await saveBackup(ctx, snapshot, 1);
  const diff = (compare_backup_id?: string) =>
    diffBackup(ctx, { trip_key: "mock-trip", backup_id, compare_backup_id });
  return { ...mock, diff, snapshot, path, lists: snapshot.itinerary.sections };
}

it("matches moves and field edits by identity even across inserted and deleted sections", async () => {
  const { lists, diff, submit, snapshot } = await setup();
  const moved = lists[4]!.blocks.shift()!;
  Object.assign(moved, {
    startTime: "14:30",
    text: "connect.sid=not-for-display",
    ["sensitive-custom-field"]: 123,
  });
  lists[5]!.blocks.push(moved);
  lists[0]!.heading = "private heading";
  lists.splice(1, 1);
  lists.unshift({ ...lists[0]!, id: 1111, blocks: [{ id: 1234, type: "unknown" }] });
  snapshot.endDate = "2025-11-16";
  const result = await diff();
  const text = result.content[0]!.text;
  expect(text).not.toMatch(
    /connect|not-for-display|ABC123|private heading|sensitive-custom-field|893453814|ChIJ/,
  );
  expect(JSON.parse(text)).toMatchObject({
    compared_to: "current",
    trip_fields: ["endDate"],
    sections: [
      { change: "modified", changed_fields: ["heading"] },
      { change: "removed" },
      { change: "added" },
    ],
    blocks: [
      { change: "removed" },
      {
        change: "moved",
        changed_fields: ["other", "startTime", "text"],
        before: { startTime: "14:00", date: "2025-11-13" },
        after: { startTime: "14:30", date: "2025-11-14" },
      },
      { change: "added" },
    ],
  });
  expect(submit).not.toHaveBeenCalled();
});

it("reports relative order only between surviving peers in the selected backups", async () => {
  const { lists, diff, ctx, snapshot } = await setup();
  lists[4]!.blocks.reverse();
  lists[4]!.blocks.unshift({ id: 124, type: "note" });
  lists.push(lists.shift()!);
  const { backup_id } = await saveBackup(ctx, snapshot, 2);
  snapshot.itinerary.sections = [];
  const result = await diff(backup_id);
  const summary = JSON.parse(result.content[0]!.text);
  expect(summary).toMatchObject({
    compared_to: "backup",
    blocks: [{ change: "reordered" }, { change: "reordered" }, { change: "added" }],
  });
  expect(summary.sections).toHaveLength(7);
  expect(summary.sections[0].change).toBe("reordered");
});
it("rejects duplicate identities, unrelated trips, other accounts and corrupt files", async () => {
  const { lists, diff, ctx, snapshot, path } = await setup();
  lists[5]!.blocks.push(lists[4]!.blocks[0]!);
  expect((await diff()).isError).toBe(true);
  lists[5]!.blocks.pop();
  expect(JSON.parse((await diff()).content[0]!.text)).toMatchObject({ sections: [], blocks: [] });
  const other = await saveBackup(ctx, { ...snapshot, id: 123 }, 2);
  expect((await diff(other.backup_id)).isError).toBe(true);
  ctx.userId = 8;
  expect((await diff()).isError).toBe(true);
  ctx.userId = 1;
  await writeFile(path, "{}");
  expect((await diff()).isError).toBe(true);
});

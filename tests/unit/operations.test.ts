import { WanderlogError } from "../../src/errors.ts";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { listOperations, undoOperation } from "../../src/tools/operations.ts";
import { submitOp } from "../../src/tools/shared.ts";
import { checklistTrip } from "../fixtures/checklist-trip.ts";
import { mockBookingContext } from "./helpers/booking-fixtures.ts";
import type { Json0Op } from "../../src/ot/apply.ts";

let backupDir: string;
let tripId = 100000;
const trip_key = checklistTrip.key;
beforeEach(async () => {
  backupDir = await mkdtemp(join(tmpdir(), "undo-test-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(backupDir, { recursive: true, force: true });
});

const edit: Json0Op = { p: ["itinerary", "sections", 2, "blocks", 0, "startTime"], oi: "15:00" };
async function setup(ops: Json0Op[] = [edit]) {
  const fake = mockBookingContext({ ...checklistTrip, id: tripId++ });
  const { ctx } = fake;
  ctx.config = {
    backupDir,
    cookieHeader: "connect.sid=mock-session-secret",
    baseUrl: "https://example.invalid",
    wsBaseUrl: "wss://example.invalid",
    userAgent: "test",
  };
  await submitOp(ctx, trip_key, async (_, submit) => submit(ops));
  async function list() {
    const text = (await listOperations(ctx, { trip_key })).content[0]!.text;
    expect(text).not.toMatch(/mock-session-secret|checklisttripkey|Park Güell/);
    return JSON.parse(text).operations as { operation_id: string; changes: number }[];
  }
  const operations = await list();
  const args = { trip_key, operation_id: operations[0]?.operation_id };
  const preview = async () => {
    const result = await undoOperation(ctx, args);
    expect(result.isError, result.content[0]!.text).toBeUndefined();
    const preview_token = /preview_token: ([a-f0-9]{64})/.exec(result.content[0]!.text)?.[1];
    expect(preview_token).toBeTruthy();
    return { ...args, preview: false, preview_token };
  };
  return { ...fake, args, list, preview, operations };
}
it("previews then undoes a batch once, preserving a later independent edit and saving a backup", async () => {
  const { ctx, entry, submit, args, preview, list, operations } = await setup([
    edit,
    {
      p: ["itinerary", "sections", 1, "blocks", 1],
      li: { id: 88001, type: "note", text: { ops: [{ insert: "private" }] } },
    },
  ]);
  expect(operations[0]!.changes).toBe(2);
  const later = entry.snapshot.itinerary.sections[2]!.blocks[1]!;
  Object.assign(later, { text: { ops: [{ insert: "Keep me" }] } });
  const saved = structuredClone(entry.snapshot.itinerary.sections);
  const approval = await preview();
  expect(await readdir(backupDir)).toHaveLength(0);
  expect(submit).toHaveBeenCalledTimes(1);
  const result = await undoOperation(ctx, approval);
  expect(result.isError, result.content[0]!.text).toBeUndefined();
  const id = JSON.parse(result.content[0]!.text).backup_id;
  expect(
    JSON.parse(await readFile(join(backupDir, "1", id + ".json"), "utf8")).snapshot.sections,
  ).toEqual(saved);
  const expected = structuredClone(checklistTrip.itinerary.sections);
  expected[2]!.blocks[1] = later;
  expect(entry.snapshot.itinerary.sections).toEqual(expected);
  expect(await list()).toHaveLength(0);
  expect((await undoOperation(ctx, args)).isError).toBe(true);
  expect((await undoOperation(ctx, approval)).isError).toBe(true);
  expect(submit).toHaveBeenCalledTimes(2);
});
it("rejects account, trip, expiry and altered target mismatches", async () => {
  const { ctx, args, entry, list, submit } = await setup();
  expect(await list()).toHaveLength(1);
  ctx.userId = 2;
  expect(await list()).toHaveLength(0);
  expect((await undoOperation(ctx, args)).isError).toBe(true);
  ctx.userId = 1;
  entry.snapshot.id++;
  expect((await undoOperation(ctx, args)).isError).toBe(true);
  entry.snapshot.id--;
  const target = entry.snapshot.itinerary.sections[2]!.blocks[0]!;
  Object.assign(target, { startTime: "16:00" });
  expect((await undoOperation(ctx, args)).isError).toBe(true);
  Object.assign(target, { startTime: "15:00" });
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3600001);
  expect(await list()).toHaveLength(0);
  expect((await undoOperation(ctx, args)).isError).toBe(true);
  expect(submit).toHaveBeenCalledTimes(1);
});
it("requires approval and rejects stale previews before writing any backup", async () => {
  const { ctx, args, entry, client, preview, submit } = await setup();
  expect((await undoOperation(ctx, { ...args, preview: false })).isError).toBe(true);
  expect((await undoOperation(ctx, { ...args, preveiw: false })).isError).toBe(true);
  const approval = await preview();
  entry.version = ++client.version;
  expect((await undoOperation(ctx, approval)).isError).toBe(true);
  expect(await readdir(backupDir)).toHaveLength(0);
  expect(submit).toHaveBeenCalledTimes(1);
});
it("can restore a removed block while keeping another day's new note", async () => {
  const { ctx, entry, preview } = await setup([
    {
      p: ["itinerary", "sections", 1, "blocks", 0],
      ld: checklistTrip.itinerary.sections[1]!.blocks[0]!,
    },
  ]);
  entry.snapshot.itinerary.sections[2]!.blocks.push({ id: 88111, type: "note" });
  expect((await undoOperation(ctx, await preview())).isError).toBeUndefined();
  expect(entry.snapshot.itinerary.sections[1]).toEqual(checklistTrip.itinerary.sections[1]);
  expect(entry.snapshot.itinerary.sections[2]!.blocks.at(-1)!.id).toBe(88111);
});
it("does not retain credential-bearing inverse patches or unsupported writes", async () => {
  const { operations } = await setup([
    { p: ["itinerary", "sections", 0, "heading"], oi: "mock-session-secret" },
  ]);
  expect(operations).toHaveLength(0);
  expect((await setup([{ p: ["title"], oi: "new title" }])).operations).toHaveLength(0);
});
it("does not repeat an ambiguously acknowledged undo", async () => {
  const { ctx, preview, list, submit } = await setup();
  const args = await preview();
  submit.mockRejectedValueOnce(new Error("WS closed"));
  const result = await undoOperation(ctx, args);
  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toContain("Safety backup");
  expect(await list()).toHaveLength(0);
  expect((await undoOperation(ctx, args)).isError).toBe(true);
  expect(submit).toHaveBeenCalledTimes(2);
});
it.each(["rename", "delete"])(
  "refuses undo of %s when the old list heading has been reused",
  async (action) => {
    const { ctx, args, entry, submit } = await setup([
      action === "rename"
        ? { p: ["itinerary", "sections", 0, "heading"], od: "Notes", oi: "Art" }
        : { p: ["itinerary", "sections", 0], ld: checklistTrip.itinerary.sections[0] },
    ]);
    entry.snapshot.itinerary.sections.find((s) => s.id === 200)!.heading = "  NoTes ";
    expect((await undoOperation(ctx, args)).isError).toBe(true);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(await readdir(backupDir)).toHaveLength(0);
  },
);
it("allows a new preview after a confirmed transport rejection", async () => {
  const { ctx, list, submit, preview } = await setup();
  const args = await preview();
  submit.mockRejectedValueOnce(new WanderlogError("Rejected", "ws_op_rejected"));
  expect((await undoOperation(ctx, args)).isError).toBe(true);
  expect(await list()).toHaveLength(1);
  expect((await undoOperation(ctx, args)).isError).toBe(true);
  expect((await undoOperation(ctx, await preview())).isError).toBeUndefined();
  expect(await list()).toHaveLength(0);
  expect(submit).toHaveBeenCalledTimes(3);
});
it("accepts reordered object properties before and after preview", async () => {
  const { ctx, entry, preview } = await setup();
  const reorderProperties = () => {
    entry.snapshot = JSON.parse(
      JSON.stringify(entry.snapshot, (_, value: unknown) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value).reverse())
          : value,
      ),
    );
  };
  reorderProperties();
  const approval = await preview();
  reorderProperties();
  expect((await undoOperation(ctx, approval)).isError).toBeUndefined();
  expect(entry.snapshot.itinerary.sections).toEqual(checklistTrip.itinerary.sections);
});
it("rejects reordered arrays before preview and during confirmation", async () => {
  const { ctx, args, entry, preview, submit } = await setup();
  const approval = await preview();
  entry.snapshot.itinerary.sections[2]!.blocks.reverse();
  expect((await undoOperation(ctx, args)).isError).toBe(true);
  expect((await undoOperation(ctx, approval)).isError).toBe(true);
  expect(submit).toHaveBeenCalledTimes(1);
});

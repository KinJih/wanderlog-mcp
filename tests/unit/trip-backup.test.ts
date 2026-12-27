import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { applyOp } from "../../src/ot/apply.ts";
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

async function preview(ctx: ReturnType<typeof setup>["ctx"], backup_id: string) {
  const result = await restoreTrip(ctx, { trip_key, backup_id, dry_run: true });
  expect(result.isError, result.content[0]!.text).toBeUndefined();
  return JSON.parse(result.content[0]!.text) as {
    preview_token?: string;
    changes: unknown;
    backup_version: number | null;
    current_version: number;
  };
}

it("stores a private itinerary-only archive without submitting a write", async () => {
  const { ctx, submit } = setup();
  const accountDir = join(backupDir, String(ctx.userId));
  await mkdir(accountDir);
  await chmod(accountDir, 0o755);
  const backup = await createBackup(ctx);
  const archive = await readFile(backup.path, "utf8");
  expect(archive).not.toMatch(
    /private-(edit|view|suggest)-key|mock-session|mock-secret|connect\.sid/,
  );
  expect(JSON.parse(archive).snapshot.sections).toEqual(mixedBlocksTrip.itinerary.sections);
  expect((await stat(backup.path)).mode & 0o777).toBe(0o600);
  expect((await stat(accountDir)).mode & 0o777).toBe(0o700);
  expect(submit).not.toHaveBeenCalled();
});

it.each([
  ["encoded session", "Copied mock-session: s%3Amock-session", true],
  ["decoded session", "Copied mock-session: s:mock-session", true],
  ["private key", "-----BEGIN RSA PRIVATE KEY-----", true],
  ["password", "password: hunter2hunter", true],
  ["bearer", "Authorization: Bearer abcdefghijklmnopqrstuvwx", true],
  ["benign secret label", "Secret: hidden beach", false],
  ["benign basic description", "Basic breakfast included", false],
])("checks notes containing %s before backing up", async (_label, insert, blocked) => {
  const { ctx, entry } = setup();
  entry.snapshot.itinerary.sections[0]!.blocks.push({
    id: 123,
    type: "note",
    text: { ops: [{ insert }] },
  });
  const result = await backupTrip(ctx, { trip_key });
  expect(result.isError).toBe(blocked ? true : undefined);
  if (!blocked) return;
  expect(result.content[0]!.text).toBe("Backup contains possible credentials in itinerary data.");
  expect(await readdir(backupDir)).toEqual([]);
});

it.each(["root", "account", "account on restore"])(
  "refuses a symlinked backup %s",
  async (kind) => {
    const { ctx } = setup();
    const target = join(backupDir, "target");
    const link = join(backupDir, kind === "root" ? "linked" : String(ctx.userId));
    if (kind === "account on restore") {
      const { backup_id } = await createBackup(ctx);
      await rename(link, target);
      await symlink(target, link, "dir");
      expect(await restoreTrip(ctx, { trip_key, backup_id, dry_run: true })).toMatchObject({
        isError: true,
        content: [{ text: "Could not read the local trip backup." }],
      });
      return;
    }
    await mkdir(target);
    await symlink(target, link, "dir");
    if (kind === "root") ctx.config.backupDir = link;
    expect(await backupTrip(ctx, { trip_key })).toMatchObject({
      isError: true,
      content: [{ text: "Could not save the local trip backup." }],
    });
    expect(await readdir(target)).toEqual([]);
  },
);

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
      { p: ["itinerary", "sections", 0, "heading"], od: "Changed after backup", oi: "Notes" },
    ]);
    client.version += 1;
  });

  const restored = await restoreTrip(ctx, {
    trip_key,
    backup_id,
    confirm: true,
    preview_token: (await preview(ctx, backup_id)).preview_token,
  });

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
])("refuses to submit for %s", async (problem) => {
  const { ctx, entry, submit } = setup();
  const { backup_id, path } = await createBackup(ctx);
  entry.snapshot.itinerary.sections[0]!.heading = "Changed after backup";
  if (problem === "unsafe current state") {
    Object.assign(entry.snapshot.itinerary.sections[0]!, { access_token: "unrecognized-secret" });
    expect(await restoreTrip(ctx, { trip_key, backup_id, dry_run: true })).toMatchObject({
      isError: true,
      content: [{ text: "Backup contains an unsafe itinerary field." }],
    });
    expect(submit).not.toHaveBeenCalled();
    return;
  }
  const { preview_token } = await preview(ctx, backup_id);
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
  }
  const result = await restoreTrip(ctx, { trip_key, backup_id, confirm: true, preview_token });
  expect(result.isError).toBe(true);
  expect(submit).not.toHaveBeenCalled();
});

it("reports the safety backup when Wanderlog rejects a write", async () => {
  const { ctx, entry, submit } = setup();
  const { backup_id } = await createBackup(ctx);
  entry.snapshot.itinerary.sections[0]!.heading = "Changed after backup";
  submit.mockRejectedValueOnce(new Error("simulated transport failure"));

  const result = await restoreTrip(ctx, {
    trip_key,
    backup_id,
    confirm: true,
    preview_token: (await preview(ctx, backup_id)).preview_token,
  });

  expect(result.isError).toBe(true);
  const response = result.content[0]!.text.split("\nSafety backup: ")[1]!;
  const { path } = JSON.parse(response) as Summary;
  expect((await stat(path)).isFile()).toBe(true);
});

it("rejects a fallback edit link when only trip.key is present", async () => {
  const { ctx, entry } = setup();
  delete entry.snapshot.editKey;
  entry.snapshot.itinerary.sections[0]!.heading = `https://wanderlog.com/plan/${entry.snapshot.key}`;
  expect((await backupTrip(ctx, { trip_key })).isError).toBe(true);
  expect(await readdir(backupDir)).toEqual([]);
});

it("allows preference cookies on backup and restore", async () => {
  const { ctx, entry } = setup();
  ctx.config.cookieHeader += "; lang=en; flag=1";
  const { backup_id } = await createBackup(ctx);
  entry.snapshot.itinerary.sections[0]!.heading = "Changed";
  expect(
    (
      await restoreTrip(ctx, {
        trip_key,
        backup_id,
        confirm: true,
        preview_token: (await preview(ctx, backup_id)).preview_token,
      })
    ).isError,
  ).toBeUndefined();
});

it("reconciles moved, added and removed sections and blocks in one submit", async () => {
  const { ctx, entry, submit } = setup();
  const { backup_id } = await createBackup(ctx);
  const sections = entry.snapshot.itinerary.sections;
  const blocks = sections[4]!.blocks;
  blocks.reverse();
  Object.assign(blocks[0]!, { extraField: true });
  blocks.push({ ...blocks[0]!, id: 123456 });
  sections[1]!.blocks.pop();
  sections.pop();
  sections.reverse();
  sections.unshift({ ...sections[0]!, id: 123456 });
  const result = await restoreTrip(ctx, {
    trip_key,
    backup_id,
    confirm: true,
    preview_token: (await preview(ctx, backup_id)).preview_token,
  });
  expect(result.isError).toBeUndefined();
  expect(submit).toHaveBeenCalledTimes(1);
  expect(entry.snapshot.itinerary.sections).toEqual(mixedBlocksTrip.itinerary.sections);
});

it.each(["insert", "same field", "lost ack"])(
  "preserves received concurrent changes on %s",
  async (race) => {
    const { ctx, entry, cache, client, submit } = setup();
    const { backup_id } = await createBackup(ctx);
    entry.snapshot.itinerary.sections[0]!.heading = "Before restore";
    const remote = structuredClone(entry.snapshot);
    const section = remote.itinerary.sections[0]!;
    if (race === "insert") section.blocks.push({ id: 123456, type: "note" });
    else section.heading = "Collaborator edit";
    submit.mockImplementationOnce(async (ops) => {
      entry.snapshot = remote;
      entry.version = ++client.version;
      if (race === "lost ack") throw new Error("timeout");
      const saved = applyOp(remote, ops);
      client.version++;
      cache.getEntry.mockResolvedValue({ ...entry, snapshot: saved, version: client.version });
    });
    const result = await restoreTrip(ctx, {
      trip_key,
      backup_id,
      confirm: true,
      preview_token: (await preview(ctx, backup_id)).preview_token,
    });
    expect(result.isError).toBe(true);
    expect(submit).toHaveBeenCalledTimes(1);
    if (race !== "lost ack") expect(result.content[0]!.text).toContain("version conflict");
    if (race === "insert") {
      const saved = (await cache.getEntry()).snapshot.itinerary.sections[0]!;
      expect(saved.heading).toBe("Notes");
      expect(saved.blocks).toEqual(section.blocks);
    }
    const recovery = JSON.parse(
      result.content[0]!.text.split("\nConcurrent changes backup: ")[1]!,
    ) as Summary;
    expect(JSON.parse(await readFile(recovery.path, "utf8")).snapshot.sections).toEqual(
      remote.itinerary.sections,
    );
  },
);

it.each(["current", "inserted", "removed"])(
  "refuses duplicate block IDs in a %s section",
  async (kind) => {
    const { ctx, entry, submit } = setup();
    const cleanBackup = kind === "inserted" ? undefined : await createBackup(ctx);
    const sections = entry.snapshot.itinerary.sections;
    if (kind === "removed") sections[4]!.id = -1;
    const blocks = sections[4]!.blocks;
    blocks.push(structuredClone(blocks[0]!));
    const { backup_id } = cleanBackup ?? (await createBackup(ctx));
    if (kind === "inserted") sections.splice(4, 1);
    const result = await restoreTrip(ctx, { trip_key, backup_id, dry_run: true });
    expect(result).toMatchObject({
      isError: true,
      content: [{ text: "Cannot restore a list with duplicate IDs." }],
    });
    expect(submit).not.toHaveBeenCalled();
  },
);

it("reports a version gap even when the refreshed itinerary matches", async () => {
  const { ctx, entry, refreshAfterSubmit } = setup();
  const { backup_id } = await createBackup(ctx);
  entry.snapshot.itinerary.sections[0]!.heading = "Changed";
  refreshAfterSubmit(() => {});
  const result = await restoreTrip(ctx, {
    trip_key,
    backup_id,
    confirm: true,
    preview_token: (await preview(ctx, backup_id)).preview_token,
  });
  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toContain("version conflict");
  expect(result.content[0]!.text).not.toContain("Concurrent changes backup:");
});

it("previews changes without submitting or creating a safety file", async () => {
  const { ctx, entry, client, submit } = setup();
  const { backup_id, path } = await createBackup(ctx);
  entry.version = client.version = 7;
  const sections = entry.snapshot.itinerary.sections;
  sections[4]!.blocks.shift();
  Object.assign(sections[4]!.blocks[0]!, { extra: 1, another: 2 });
  sections.push({
    id: 999,
    type: "normal",
    mode: "placeList",
    date: null,
    heading: "Extra",
    blocks: [{ type: "place", id: 8787 }],
  });
  const before = structuredClone(entry.snapshot);
  const result = await preview(ctx, backup_id);
  expect(result).toMatchObject({
    dry_run: true,
    restored: false,
    current_version: 7,
    backup_version: 1,
    preview_token: expect.any(String),
    changes: {
      sections: { removed: 1 },
      blocks: { added: 1, removed: 1, modified: 1 },
      places_added: 1,
      places_removed: 1,
      notes_modified: 1,
      custom_lists_removed: 1,
    },
  });
  expect(entry.snapshot).toEqual(before);
  expect(submit).not.toHaveBeenCalled();
  expect(await readdir(dirname(path))).toEqual([`${backup_id}.json`]);
});

it.each([
  "version",
  "content",
  "backup",
  "missing token",
  "missing approval",
  "denied approval",
  "mixed flags",
])("rejects confirmation with %s before writing", async (problem) => {
  const { ctx, entry, client, submit } = setup();
  const { backup_id, path } = await createBackup(ctx);
  const other = await createBackup(ctx);
  entry.snapshot.itinerary.sections[0]!.heading = "Change";
  const { preview_token } = await preview(ctx, backup_id);
  if (problem === "version") entry.version = ++client.version;
  if (problem === "content") entry.snapshot.itinerary.sections[0]!.heading = "Different";
  const result = await restoreTrip(ctx, {
    trip_key,
    backup_id: problem === "backup" ? other.backup_id : backup_id,
    preview_token: problem === "missing token" ? undefined : preview_token,
    confirm: problem === "missing approval" ? undefined : problem !== "denied approval",
    dry_run: problem === "mixed flags",
  });
  expect(result.isError).toBe(true);
  if (problem.endsWith("approval")) expect(result.content[0]!.text).toContain("confirm: true");
  expect(submit).not.toHaveBeenCalled();
  expect(await readdir(dirname(path))).toHaveLength(2);
  if (problem === "version") {
    const fresh = await preview(ctx, backup_id);
    expect(fresh.preview_token).not.toEqual(preview_token);
    expect(
      (
        await restoreTrip(ctx, {
          trip_key,
          backup_id,
          confirm: true,
          preview_token: fresh.preview_token,
        })
      ).isError,
    ).toBeUndefined();
  }
});

it("supports archives created before tripVersion and omits confirmation for identical trips", async () => {
  const { ctx, entry, submit } = setup();
  const { backup_id, path } = await createBackup(ctx);
  const archive = JSON.parse(await readFile(path, "utf8"));
  delete archive.snapshot.tripVersion;
  archive.sha256 = createHash("sha256").update(JSON.stringify(archive.snapshot)).digest("hex");
  await writeFile(path, JSON.stringify(archive));
  const identical = await preview(ctx, backup_id);
  expect(identical.backup_version).toBeNull();
  expect(identical.preview_token).toBeUndefined();
  expect(submit).not.toHaveBeenCalled();
  entry.snapshot.itinerary.sections[0]!.heading = "Changed";
  const { preview_token } = await preview(ctx, backup_id);
  expect(
    (await restoreTrip(ctx, { trip_key, backup_id, confirm: true, preview_token })).isError,
  ).toBeUndefined();
});

it("preserves omitted dates on undated live sections without accepting missing day dates", async () => {
  const { ctx, entry } = setup();
  const section = entry.snapshot.itinerary.sections[0]!;
  section.mode = "placeList";
  Reflect.deleteProperty(section, "date");
  const backup = await createBackup(ctx);
  const stored = JSON.parse(await readFile(backup.path, "utf8"));
  expect(stored.snapshot.sections[0]).not.toHaveProperty("date");
  expect((await preview(ctx, backup.backup_id)).preview_token).toBeUndefined();
  section.mode = "dayPlan";
  expect((await backupTrip(ctx, { trip_key })).isError).toBe(true);
});

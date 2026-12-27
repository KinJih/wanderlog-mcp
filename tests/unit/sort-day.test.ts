import { describe, expect, it, vi } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import { sortDay } from "../../src/tools/sort-day.ts";
import type { PlaceBlock, TripPlan } from "../../src/types.ts";
import { checklistTrip } from "../fixtures/checklist-trip.ts";

function place(id: number, startTime?: string): PlaceBlock {
  return {
    id,
    type: "place",
    place: { name: "Cafe", place_id: String(id) },
    imageKeys: ["photo"],
    startTime,
  };
}

function setup(remoteEdit?: (snapshot: TripPlan) => void) {
  const entry = { snapshot: structuredClone(checklistTrip), version: 1 };
  const day = entry.snapshot.itinerary.sections[2]!;
  const [untimed, note, checklist] = day.blocks;
  day.blocks = [
    note!,
    place(1, "16:00"),
    untimed!,
    place(2, "24:00"),
    checklist!,
    place(3, "2026-06-01T09:00:00-07:00"),
    place(4, "09:00"),
    place(5, "00:00"),
    place(6, "bad"),
  ];
  const writes: Json0Op[][] = [];
  let refreshed: TripPlan | undefined;
  const client = {
    isSubscribed: true,
    version: 1,
    async submit(ops: Json0Op[]) {
      writes.push(ops);
      this.version++;
      if (remoteEdit) {
        refreshed = applyOp(entry.snapshot, ops);
        remoteEdit(refreshed);
        this.version++;
      }
    },
  };
  const getEntry = vi.fn(async () =>
    refreshed ? { snapshot: refreshed, version: client.version, client } : entry,
  );
  const ctx = {
    pool: { get: () => client },
    tripCache: {
      getEntry,
      invalidate: vi.fn(),
      applyLocalOp: (_key: string, ops: Json0Op[], version: number) => {
        entry.snapshot = applyOp(entry.snapshot, ops);
        entry.version = version;
      },
    },
  } as unknown as AppContext;
  return {
    entry,
    day,
    writes,
    getEntry,
    run: (day = "day 1") => sortDay(ctx, { trip_key: entry.snapshot.key, day }),
  };
}

describe("sortDay", () => {
  it("sorts local minutes stably in one submission, keeping fixed slots and complete blocks", async () => {
    const { entry, writes, run } = setup();
    const expected = structuredClone(entry.snapshot);
    const blocks = expected.itinerary.sections[2]!.blocks;
    [blocks[1], blocks[7]] = [blocks[7]!, blocks[1]!];
    expect((await run("2026-06-01")).isError).not.toBe(true);
    expect(entry.snapshot).toEqual(expected);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.every((op) => "lm" in op)).toBe(true);
    expect((await run()).isError).not.toBe(true);
    expect(writes).toHaveLength(1);
  });
  it("handles a cycle of three places across fixed blocks", async () => {
    const { entry, day, run } = setup();
    day.blocks = [
      place(1, "11:00"),
      day.blocks[0]!,
      place(2, "12:00"),
      day.blocks[4]!,
      place(3, "10:00"),
    ];
    expect((await run()).isError).not.toBe(true);
    expect(entry.snapshot.itinerary.sections[2]!.blocks.map((b) => b.id)).toEqual([
      3, 60002, 1, 60003, 2,
    ]);
  });
  it("does not write an empty day", async () => {
    const { run, writes } = setup();
    expect((await run("day 2")).isError).not.toBe(true);
    expect(writes).toHaveLength(0);
  });
  it("rejects unknown days and ambiguous dates before writing", async () => {
    const { entry, day, run, writes } = setup();
    entry.snapshot.itinerary.sections[3]!.date = day.date;
    expect((await run("day 99")).isError).toBe(true);
    expect((await run("2026-06-01")).isError).toBe(true);
    expect(writes).toHaveLength(0);
    expect((await run("day 1")).isError).not.toBe(true);
    expect(writes).toHaveLength(1);
  });
  it("moves both tied places using local ISO time and preserves their order", async () => {
    const { entry, day, run } = setup();
    day.blocks = [
      place(1, "14:00"),
      day.blocks[0]!,
      place(2, "2026-06-01T09:00:00-07:00"),
      place(3, "09:00"),
    ];
    expect((await run()).isError).not.toBe(true);
    expect(entry.snapshot.itinerary.sections[2]!.blocks.map((b) => b.id)).toEqual([2, 60002, 3, 1]);
  });

  it("rejects duplicate section IDs before writing even when the day number is unique", async () => {
    const { entry, day, run, writes } = setup();
    entry.snapshot.itinerary.sections[0]!.id = day.id;
    expect((await run()).isError).toBe(true);
    expect(writes).toHaveLength(0);
  });

  it("rejects an invalid day ID before writing", async () => {
    const { day, run, writes } = setup();
    day.id = Number.NaN;
    expect((await run()).isError).toBe(true);
    expect(writes).toHaveLength(0);
  });

  it.each(["changed time", "duplicate ID", "wrong order"])(
    "checks the refreshed snapshot after a concurrent edit (%s)",
    async (change) => {
      const { run, writes, getEntry } = setup((snapshot) => {
        const sections = snapshot.itinerary.sections;
        const day = sections[2]!;
        if (change === "changed time") (day.blocks[1] as PlaceBlock).startTime = "17:00";
        if (change === "duplicate ID") sections[3]!.id = day.id;
        if (change === "wrong order") day.blocks.reverse();
      });
      const result = await run();
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain("verify");
      expect(getEntry).toHaveBeenCalledTimes(2);
      expect(writes).toHaveLength(1);
    },
  );

  it("accepts unrelated changes after a refresh", async () => {
    const { run, writes, getEntry } = setup((snapshot) => {
      snapshot.title = "Edited";
    });
    expect((await run()).isError).not.toBe(true);
    expect(getEntry).toHaveBeenCalledTimes(2);
    expect(writes).toHaveLength(1);
  });
});

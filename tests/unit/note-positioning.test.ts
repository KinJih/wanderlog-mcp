import { describe, expect, it } from "vitest";
import type { CacheEntry } from "../../src/cache/trip-cache.ts";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import { addNote } from "../../src/tools/add-note.ts";
import { moveBlock } from "../../src/tools/move-block.ts";
import type { Block, TripPlan } from "../../src/types.ts";

function place(id: number, name: string): Block {
  return { id, type: "place", place: { name, place_id: `ChIJ_${id}` }, startTime: "09:00" };
}

function note(id: number, text: string): Block {
  return { id, type: "note", text: { ops: [{ insert: `${text}\n` }] } } as Block;
}

function fixture(): TripPlan {
  return {
    id: 1,
    key: "trip",
    title: "Note test",
    userId: 1,
    privacy: "private",
    startDate: "2026-08-01",
    endDate: "2026-08-02",
    days: 2,
    placeCount: 4,
    schemaVersion: 2,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    contributors: [],
    itinerary: {
      sections: [
        {
          id: 10,
          type: "normal",
          mode: "placeList",
          heading: "Places to visit",
          date: null,
          blocks: [],
        },
        {
          id: 20,
          type: "normal",
          mode: "dayPlan",
          heading: "",
          date: "2026-08-01",
          blocks: [
            place(101, "Alpha Museum"),
            note(102, "Walk five minutes to the cafe."),
            place(103, "Bravo Cafe"),
            note(104, "Walk back to the hotel."),
          ],
        },
        {
          id: 30,
          type: "normal",
          mode: "dayPlan",
          heading: "",
          date: "2026-08-02",
          blocks: [place(201, "Delta Tower"), note(202, "Walk back to the hotel.")],
        },
      ],
    },
  };
}

function makeFakeContext(trip: TripPlan): {
  ctx: AppContext;
  submittedOps: Json0Op[][];
  dayIds: (sectionIndex: number) => number[];
} {
  const entry: CacheEntry = { snapshot: structuredClone(trip), version: 1, geos: [] };
  const submittedOps: Json0Op[][] = [];
  const client = {
    isSubscribed: true,
    version: 1,
    async submit(ops: Json0Op[]) {
      submittedOps.push(ops);
      this.version += 1;
    },
  };
  const ctx = {
    userId: 42,
    pool: { get: () => client },
    tripCache: {
      getEntry: async () => entry,
      applyLocalOp: (_tripKey: string, ops: Json0Op[], version: number) => {
        entry.snapshot = applyOp(entry.snapshot, ops);
        entry.version = version;
      },
      invalidate: () => {},
    },
  } as unknown as AppContext;
  return {
    ctx,
    submittedOps,
    dayIds: (sectionIndex) =>
      entry.snapshot.itinerary.sections[sectionIndex]!.blocks.map((b) =>
        b.type === "note" && b.id > 1_000 ? 0 : b.id,
      ),
  };
}

const text = (result: { content: Array<{ text: string }> }) => result.content[0]!.text;

describe("addNote placement", () => {
  it("inserts at a 1-based position", async () => {
    const fake = makeFakeContext(fixture());
    const result = await addNote(fake.ctx, {
      trip_key: "trip",
      text: "Buy tickets at the door.",
      day: "2026-08-01",
      position: 2,
    });
    expect(result.isError).toBeUndefined();
    expect(text(result)).toContain("day 2026-08-01 at position 2");
    expect(fake.submittedOps[0]![0]!.p).toEqual(["itinerary", "sections", 1, "blocks", 1]);
    expect(fake.dayIds(1)).toEqual([101, 0, 102, 103, 104]);
  });

  it("treats the position after the last block as an append", async () => {
    const fake = makeFakeContext(fixture());
    const result = await addNote(fake.ctx, {
      trip_key: "trip",
      text: "End of day.",
      day: "2026-08-01",
      position: 5,
    });
    expect(text(result)).not.toContain("at position");
    expect(fake.dayIds(1)).toEqual([101, 102, 103, 104, 0]);
  });

  it("rejects a position past the end without submitting", async () => {
    const fake = makeFakeContext(fixture());
    const result = await addNote(fake.ctx, {
      trip_key: "trip",
      text: "Too far.",
      day: "2026-08-01",
      position: 6,
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Use a position from 1 to 5");
    expect(fake.submittedOps).toHaveLength(0);
  });

  it("takes the day from the place it is placed after", async () => {
    const fake = makeFakeContext(fixture());
    const result = await addNote(fake.ctx, {
      trip_key: "trip",
      text: "Taxi to the tower.",
      after: "Delta Tower",
    });
    expect(result.isError).toBeUndefined();
    expect(text(result)).toContain("day 2026-08-02 at position 2");
    expect(fake.dayIds(2)).toEqual([201, 0, 202]);
  });

  it("inserts before another note", async () => {
    const fake = makeFakeContext(fixture());
    await addNote(fake.ctx, {
      trip_key: "trip",
      text: "Coffee break.",
      before: "note: walk five minutes",
    });
    expect(fake.dayIds(1)).toEqual([101, 0, 102, 103, 104]);
  });

  it("uses the day to pick between notes with the same text", async () => {
    const ambiguous = makeFakeContext(fixture());
    const result = await addNote(ambiguous.ctx, {
      trip_key: "trip",
      text: "Dinner nearby.",
      before: "note: Walk back to the hotel",
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("is ambiguous");
    expect(text(result)).toContain("day 2026-08-02");
    expect(ambiguous.submittedOps).toHaveLength(0);

    const scoped = makeFakeContext(fixture());
    await addNote(scoped.ctx, {
      trip_key: "trip",
      text: "Dinner nearby.",
      day: "2026-08-02",
      before: "note: Walk back to the hotel",
    });
    expect(scoped.dayIds(2)).toEqual([201, 0, 202]);
  });

  it("rejects an anchor that is not in the given day", async () => {
    const fake = makeFakeContext(fixture());
    const result = await addNote(fake.ctx, {
      trip_key: "trip",
      text: "Wrong day.",
      day: "2026-08-02",
      after: "Bravo Cafe",
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('"Bravo Cafe" is not in day 2026-08-02');
    expect(fake.submittedOps).toHaveLength(0);
  });

  it("accepts at most one placement", async () => {
    const fake = makeFakeContext(fixture());
    const result = await addNote(fake.ctx, {
      trip_key: "trip",
      text: "Both.",
      position: 1,
      after: "Bravo Cafe",
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("at most one of position, before, or after");
    expect(fake.submittedOps).toHaveLength(0);
  });
});

describe("moveBlock with notes", () => {
  it("moves a note to a position", async () => {
    const fake = makeFakeContext(fixture());
    const result = await moveBlock(fake.ctx, {
      trip_key: "trip",
      block: "note: Walk five minutes",
      position: 1,
    });
    expect(result.isError).toBeUndefined();
    expect(text(result)).toContain('note "Walk five minutes to the cafe."');
    expect(fake.dayIds(1)).toEqual([102, 101, 103, 104]);
  });

  it("moves a place after a note", async () => {
    const fake = makeFakeContext(fixture());
    await moveBlock(fake.ctx, {
      trip_key: "trip",
      block: "Alpha Museum",
      after: "note: Walk back to the hotel",
    });
    expect(fake.dayIds(1)).toEqual([102, 103, 104, 101]);
  });

  it("narrows a repeated note to the day of its target", async () => {
    const fake = makeFakeContext(fixture());
    const result = await moveBlock(fake.ctx, {
      trip_key: "trip",
      block: "note: Walk back to the hotel",
      before: "Delta Tower",
    });
    expect(result.isError).toBeUndefined();
    expect(fake.dayIds(2)).toEqual([202, 201]);
    expect(fake.dayIds(1)).toEqual([101, 102, 103, 104]);
  });

  it("lists candidates for a note that stays ambiguous", async () => {
    const fake = makeFakeContext(fixture());
    const result = await moveBlock(fake.ctx, {
      trip_key: "trip",
      block: "note: Walk",
      position: 1,
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("is ambiguous");
    expect(text(result)).toContain("longer part of the note's text");
    expect(fake.submittedOps).toHaveLength(0);
  });

  it("explains how to reference notes when nothing matches", async () => {
    const fake = makeFakeContext(fixture());
    const missing = await moveBlock(fake.ctx, {
      trip_key: "trip",
      block: "note: Ferry to the island",
      position: 1,
    });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toContain("note's exact wording");

    const place = await moveBlock(fake.ctx, {
      trip_key: "trip",
      block: "Walk five minutes",
      position: 1,
    });
    expect(text(place)).toContain('write "note:"');
    expect(fake.submittedOps).toHaveLength(0);
  });
});

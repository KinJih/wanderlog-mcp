import { describe, expect, it } from "vitest";
import type { CacheEntry } from "../../src/cache/trip-cache.ts";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import { deltaPlainText } from "../../src/rich-text.ts";
import { addPlace } from "../../src/tools/add-place.ts";
import { annotatePlace } from "../../src/tools/annotate-place.ts";
import { buildNoteAppendDelta } from "../../src/tools/shared.ts";
import type { Block, QuillDelta, TripPlan } from "../../src/types.ts";

function place(id: number, name: string, text?: QuillDelta): Block {
  return {
    id,
    type: "place",
    place: { name, place_id: `ChIJ_${id}`, geometry: { location: { lat: 40.78, lng: -73.97 } } },
    ...(text ? { text } : {}),
  };
}

function note(id: number, text: string): Block {
  return { id, type: "note", text: { ops: [{ insert: `${text}\n` }] } } as Block;
}

function fixture(): TripPlan {
  return {
    id: 1,
    key: "trip",
    title: "Placement test",
    userId: 1,
    privacy: "private",
    startDate: "2026-08-01",
    endDate: "2026-08-02",
    days: 2,
    placeCount: 3,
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
          id: 15,
          type: "normal",
          mode: "placeList",
          heading: "Restaurants",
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
            place(101, "Main Square", {
              ops: [
                { insert: "Main square, " },
                { insert: "cathedral", attributes: { bold: true } },
                { insert: "\n" },
              ],
            }),
            note(102, "Walk north along Main Street."),
            place(103, "North Park"),
          ],
        },
        {
          id: 30,
          type: "normal",
          mode: "dayPlan",
          heading: "",
          date: "2026-08-02",
          blocks: [place(201, "Old Ruins")],
        },
      ],
    },
  };
}

function makeFakeContext(trip: TripPlan): {
  ctx: AppContext;
  submittedOps: Json0Op[][];
  ids: (sectionIndex: number) => number[];
  block: (sectionIndex: number, blockIndex: number) => Block;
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
    rest: {
      searchPlacesAutocomplete: async ({ input }: { input: string }) => [
        { description: input, place_id: `pid_${input}` },
      ],
      getPlaceDetails: async (placeId: string) => ({
        name: placeId.replace(/^pid_/, ""),
        place_id: placeId,
      }),
      getPlacePhotos: async () => [],
    },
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
    ids: (sectionIndex) =>
      entry.snapshot.itinerary.sections[sectionIndex]!.blocks.map((b) => (b.id > 1_000 ? 0 : b.id)),
    block: (sectionIndex, blockIndex) =>
      entry.snapshot.itinerary.sections[sectionIndex]!.blocks[blockIndex]!,
  };
}

const text = (result: { content: Array<{ text: string }> }) => result.content[0]!.text;

describe("addPlace placement", () => {
  it("inserts after a place, in that place's day", async () => {
    const fake = makeFakeContext(fixture());
    const result = await addPlace(fake.ctx, {
      trip_key: "trip",
      place: "City Cathedral",
      after: "Main Square",
    });
    expect(result.isError).toBeUndefined();
    expect(text(result)).toContain("day 2026-08-01 at position 2");
    expect(fake.ids(2)).toEqual([101, 0, 102, 103]);
  });

  it("inserts before a note in the given day, with its note and times", async () => {
    const fake = makeFakeContext(fixture());
    await addPlace(fake.ctx, {
      trip_key: "trip",
      place: "Town Hall",
      day: "2026-08-01",
      before: "note: Walk north",
      note: "Murals. Free.",
      start_time: "19:00",
      end_time: "19:10",
    });
    expect(fake.ids(2)).toEqual([101, 0, 102, 103]);
    expect(fake.block(2, 1)).toMatchObject({ startTime: "19:00", endTime: "19:10" });
    expect(deltaPlainText((fake.block(2, 1) as { text: QuillDelta }).text).trim()).toBe(
      "Murals. Free.",
    );
  });

  it("inserts at a position", async () => {
    const fake = makeFakeContext(fixture());
    await addPlace(fake.ctx, {
      trip_key: "trip",
      place: "Blue Lagoon",
      day: "2026-08-02",
      position: 1,
    });
    expect(fake.ids(3)).toEqual([0, 201]);
  });

  it("still appends without a placement", async () => {
    const fake = makeFakeContext(fixture());
    await addPlace(fake.ctx, { trip_key: "trip", place: "Corner Bistro", day: "2026-08-02" });
    expect(fake.ids(3)).toEqual([201, 0]);
  });

  it("rejects an anchor outside the given day without submitting", async () => {
    const fake = makeFakeContext(fixture());
    const result = await addPlace(fake.ctx, {
      trip_key: "trip",
      place: "Corner Bistro",
      day: "2026-08-02",
      after: "Main Square",
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('"Main Square" is not in day 2026-08-02');
    expect(fake.submittedOps).toHaveLength(0);
  });

  it("rejects placement with two destinations or two placements", async () => {
    const fake = makeFakeContext(fixture());
    const both = await addPlace(fake.ctx, {
      trip_key: "trip",
      place: "Corner Bistro",
      day: "2026-08-02",
      section: "Restaurants",
      position: 1,
    });
    expect(text(both)).toContain("either day or section");
    const two = await addPlace(fake.ctx, {
      trip_key: "trip",
      place: "Corner Bistro",
      position: 1,
      after: "Main Square",
    });
    expect(text(two)).toContain("at most one of position, before, or after");
    expect(fake.submittedOps).toHaveLength(0);
  });
});

describe("overnight place schedules", () => {
  it("adds an overnight visit only with explicit confirmation", async () => {
    const fake = makeFakeContext(fixture());
    const args = {
      trip_key: "trip",
      place: "Night market",
      start_time: "22:00",
      end_time: "01:30",
    };
    expect(text(await addPlace(fake.ctx, args))).toContain("overnight: true");
    expect(fake.submittedOps).toHaveLength(0);
    expect((await addPlace(fake.ctx, { ...args, overnight: true })).isError).toBeUndefined();
    expect(fake.block(0, 0)).toMatchObject({ startTime: "22:00", endTime: "01:30" });
  });

  it("compares a new end time to the clock in a stored ISO start", async () => {
    const startTime = "2026-06-01T09:00:00Z";
    const trip = fixture();
    Object.assign(trip.itinerary.sections[2]!.blocks[2]!, { startTime });
    const fake = makeFakeContext(trip);
    const edit = { trip_key: "trip", place: "North Park" };
    expect(
      text(await annotatePlace(fake.ctx, { ...edit, end_time: "2026-06-01T10:00:00Z" })),
    ).toContain("Invalid end_time");
    expect(fake.submittedOps).toHaveLength(0);
    expect((await annotatePlace(fake.ctx, { ...edit, end_time: "10:00" })).isError).toBeUndefined();
    expect(fake.block(2, 2)).toMatchObject({ startTime, endTime: "10:00" });
  });

  it("requires overnight confirmation with a stored ISO end and preserves its offset", async () => {
    const endTime = "2026-06-02T01:30:00+08:00";
    const trip = fixture();
    Object.assign(trip.itinerary.sections[2]!.blocks[2]!, { endTime });
    const fake = makeFakeContext(trip);
    const edit = { trip_key: "trip", place: "North Park", start_time: "22:00" };
    expect(text(await annotatePlace(fake.ctx, edit))).toContain("overnight: true");
    expect(fake.submittedOps).toHaveLength(0);
    expect((await annotatePlace(fake.ctx, { ...edit, overnight: true })).isError).toBeUndefined();
    expect(fake.block(2, 2)).toMatchObject({ startTime: "22:00", endTime });
  });

  it("checks the stored start time before changing a note and end time", async () => {
    const trip = fixture();
    Object.assign(trip.itinerary.sections[2]!.blocks[2]!, { startTime: "22:00" });
    const fake = makeFakeContext(trip);
    const args = { trip_key: "trip", place: "North Park", note: "Late show", end_time: "01:30" };
    expect(text(await annotatePlace(fake.ctx, args))).toContain("overnight: true");
    expect(fake.submittedOps).toHaveLength(0);
    expect((await annotatePlace(fake.ctx, { ...args, overnight: true })).isError).toBeUndefined();
    expect(fake.block(2, 2)).toMatchObject({ startTime: "22:00", endTime: "01:30" });
    expect(
      (await annotatePlace(fake.ctx, { trip_key: "trip", place: args.place, note: "Doors at ten" }))
        .isError,
    ).toBeUndefined();
  });
});

describe("annotatePlace append_note", () => {
  it("appends after the existing text and keeps its formatting", async () => {
    const fake = makeFakeContext(fixture());
    const result = await annotatePlace(fake.ctx, {
      trip_key: "trip",
      place: "Main Square",
      append_note: "Free.",
    });
    expect(result.isError).toBeUndefined();
    expect(text(result)).toContain('Appended to note: "Free."');
    expect((fake.block(2, 0) as { text: QuillDelta }).text).toEqual({
      ops: [
        { insert: "Main square, " },
        { insert: "cathedral", attributes: { bold: true } },
        { insert: " Free.\n" },
      ],
    });
  });

  it("sets the note when the place has none, together with times", async () => {
    const fake = makeFakeContext(fixture());
    await annotatePlace(fake.ctx, {
      trip_key: "trip",
      place: "North Park",
      append_note: "Colonial church square. Free.",
      start_time: "19:15",
      end_time: "20:00",
    });
    expect(fake.block(2, 2)).toMatchObject({
      startTime: "19:15",
      endTime: "20:00",
      text: { ops: [{ insert: "Colonial church square. Free.\n" }] },
    });
  });

  it("rejects note together with append_note", async () => {
    const fake = makeFakeContext(fixture());
    const result = await annotatePlace(fake.ctx, {
      trip_key: "trip",
      place: "Main Square",
      note: "New",
      append_note: "More",
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("either note or append_note");
    expect(fake.submittedOps).toHaveLength(0);
  });
});

describe("buildNoteAppendDelta", () => {
  it("inserts ahead of a list line's terminator so the list format stays", () => {
    const existing = {
      ops: [{ insert: "Item" }, { insert: "\n", attributes: { list: "bullet" } }],
    };
    expect(buildNoteAppendDelta(existing, "two")).toEqual([{ retain: 4 }, { insert: " two" }]);
  });

  it("adds no extra space after trailing whitespace", () => {
    expect(buildNoteAppendDelta({ ops: [{ insert: "Done. \n" }] }, "More")).toEqual([
      { retain: 6 },
      { insert: "More" },
    ]);
  });

  it("attaches text that starts with punctuation without a space", () => {
    expect(buildNoteAppendDelta({ ops: [{ insert: "Main square\n" }] }, ". Free.")).toEqual([
      { retain: 11 },
      { insert: ". Free." },
    ]);
  });

  it("adds the terminator when the existing text has none", () => {
    expect(buildNoteAppendDelta({ ops: [{ insert: "Text" }] }, "more")).toEqual([
      { retain: 4 },
      { insert: " more" },
      { insert: "\n" },
    ]);
  });
});

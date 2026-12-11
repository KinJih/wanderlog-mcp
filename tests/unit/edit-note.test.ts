import { describe, expect, it } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import type { TripPlan } from "../../src/types.ts";
import { editNote, findEditTargets } from "../../src/tools/edit-note.ts";
import { checklistTrip } from "../fixtures/checklist-trip.ts";
import { mixedBlocksTrip } from "../fixtures/mixed-blocks-trip.ts";

function fresh(trip: TripPlan): TripPlan {
  return structuredClone(trip);
}

const overlappingTextTrip: TripPlan = {
  ...checklistTrip,
  itinerary: {
    sections: [
      {
        id: 1,
        type: "normal",
        mode: "placeList",
        heading: "Trip Preparations",
        date: null,
        blocks: [
          {
            id: 10,
            type: "checklist",
            title: "Packing list",
            items: [{ id: 11, checked: false, text: { ops: [{ insert: "Bring ID\n" }] } }],
          },
          {
            id: 20,
            type: "checklist",
            title: "Day bag: Bring ID",
            items: [{ id: 21, checked: true, text: { ops: [{ insert: "Bring ID\n" }] } }],
          },
        ],
      },
      {
        id: 2,
        type: "normal",
        mode: "dayPlan",
        heading: "",
        date: "2026-06-01",
        blocks: [
          {
            id: 30,
            type: "place",
            place: {
              name: "Park Güell",
              place_id: "ChIJguell",
              geometry: { location: { lat: 41.4145, lng: 2.1527 } },
            },
            text: { ops: [{ insert: "Packing list\n" }] },
          },
        ],
      },
      {
        id: 3,
        type: "textOnly",
        mode: "placeList",
        heading: "Notes",
        date: null,
        blocks: [{ id: 40, type: "note", text: { ops: [{ insert: "Packing list\n" }] } }],
      },
    ],
  },
};

function makeFakeContext(trip: TripPlan): {
  ctx: AppContext;
  submittedOps: Json0Op[][];
  invalidateCount: { value: number };
  getSnapshot: () => TripPlan;
} {
  const submittedOps: Json0Op[][] = [];
  const invalidateCount = { value: 0 };
  const entry = { snapshot: structuredClone(trip), version: 1, geos: [] };

  const client = {
    isSubscribed: true,
    version: 1,
    async submit(ops: Json0Op[]) {
      submittedOps.push(ops);
      this.version++;
    },
  };
  const ctx = {
    pool: { get: () => client },
    tripCache: {
      get: async () => entry.snapshot,
      getEntry: async () => entry,
      applyLocalOp: (_key: string, ops: Json0Op[], version: number) => {
        entry.snapshot = applyOp(entry.snapshot, ops);
        entry.version = version;
      },
      invalidate: () => {
        invalidateCount.value++;
      },
    },
  } as unknown as AppContext;

  return { ctx, submittedOps, invalidateCount, getSnapshot: () => entry.snapshot };
}

// ---------------------------------------------------------------------------
// findEditTargets — note blocks
// ---------------------------------------------------------------------------

describe("findEditTargets — note blocks", () => {
  it("finds a note block by substring", () => {
    const trip = fresh(mixedBlocksTrip);
    const results = findEditTargets(trip, "nakamise");
    expect(results).toHaveLength(1);
    expect(results[0]!.kind).toBe("rich-text");
    expect(results[0]!.preview).toContain("Note:");
    expect(results[0]!.preview).toContain("Nakamise");
  });

  it("is case-insensitive", () => {
    const trip = fresh(checklistTrip);
    const results = findEditTargets(trip, "SUNSCREEN");
    expect(results).toHaveLength(1);
  });

  it("returns empty array for no match", () => {
    const trip = fresh(checklistTrip);
    expect(findEditTargets(trip, "xyz_impossible")).toHaveLength(0);
  });

  it("returns correct fieldPath for note block", () => {
    const trip = fresh(checklistTrip);
    const results = findEditTargets(trip, "sunscreen");
    expect(results).toHaveLength(1);
    const target = results[0]!;
    expect(target.fieldPath).toContain("text");
    expect(target.fieldPath).toContain("blocks");
  });

  it("records correct offset for note match", () => {
    const trip = fresh(mixedBlocksTrip);
    const results = findEditTargets(trip, "Check out the");
    expect(results).toHaveLength(1);
    const target = results[0]!;
    expect(target.offset).toBe(0);
    expect(target.matchedLen).toBe("Check out the".length);
  });

  it("detects cross-boundary match (span two ops)", () => {
    const trip = fresh(mixedBlocksTrip);
    // "Check out the Nakamise" spans op[0] ("Check out the ") and op[1] ("Nakamise...")
    const results = findEditTargets(trip, "Check out the Nakamise");
    expect(results).toHaveLength(1);
    const target = results[0]!;
    if (target.kind !== "rich-text") throw new Error("expected rich-text");
    expect(target.crossesBoundary).toBe(true);
  });

  it("does not flag as cross-boundary when match is within one op", () => {
    const trip = fresh(mixedBlocksTrip);
    const results = findEditTargets(trip, "Nakamise shopping street");
    expect(results).toHaveLength(1);
    const target = results[0]!;
    if (target.kind !== "rich-text") throw new Error("expected rich-text");
    expect(target.crossesBoundary).toBe(false);
  });

  it("filters by day", () => {
    const trip = fresh(checklistTrip);
    const onDay1 = findEditTargets(trip, "sunscreen", "day 1");
    expect(onDay1).toHaveLength(1);
    const onDay2 = findEditTargets(trip, "sunscreen", "day 2");
    expect(onDay2).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// findEditTargets — place annotations
// ---------------------------------------------------------------------------

describe("findEditTargets — place annotations", () => {
  it("finds place annotation text", () => {
    const trip: TripPlan = {
      ...fresh(checklistTrip),
      itinerary: {
        sections: [
          {
            id: 1,
            type: "normal",
            mode: "dayPlan",
            heading: "",
            date: "2026-06-01",
            blocks: [
              {
                id: 50,
                type: "place",
                place: {
                  name: "Sensō-ji",
                  place_id: "ChIJyyy",
                  geometry: { location: { lat: 35.71, lng: 139.79 } },
                },
                text: { ops: [{ insert: "Arrive before 9am to avoid crowds.\n" }] },
              },
            ],
          },
        ],
      },
    };
    const results = findEditTargets(trip, "avoid crowds");
    expect(results).toHaveLength(1);
    expect(results[0]!.kind).toBe("rich-text");
    expect(results[0]!.preview).toContain("Sensō-ji");
    expect(results[0]!.label).toContain("Sensō-ji");
  });

  it("skips place blocks with no text annotation", () => {
    const trip = fresh(checklistTrip);
    // Park Güell has no text annotation
    const results = findEditTargets(trip, "Park");
    expect(results).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// findEditTargets — checklist blocks
// ---------------------------------------------------------------------------

describe("findEditTargets — checklist blocks", () => {
  it("finds checklist title", () => {
    const trip = fresh(checklistTrip);
    const results = findEditTargets(trip, "Packing list");
    expect(results).toHaveLength(1);
    expect(results[0]!.kind).toBe("plain");
    expect(results[0]!.label).toBe("checklist title");
    expect(results[0]!.preview).toContain("Packing list");
  });

  it("finds checklist item text", () => {
    const trip = fresh(checklistTrip);
    const results = findEditTargets(trip, "Book tickets online");
    expect(results).toHaveLength(1);
    expect(results[0]!.kind).toBe("rich-text");
    expect(results[0]!.label).toBe("checklist item");
  });

  it("finds checklist item case-insensitively", () => {
    const trip = fresh(checklistTrip);
    expect(findEditTargets(trip, "PACK COMFORTABLE")).toHaveLength(1);
  });

  it("plain target stores correct oldValue and offset", () => {
    const trip = fresh(checklistTrip);
    const results = findEditTargets(trip, "Packing");
    expect(results).toHaveLength(1);
    const target = results[0]!;
    if (target.kind !== "plain") throw new Error("expected plain");
    expect(target.oldValue).toBe("Packing list");
    expect(target.offset).toBe(0);
    expect(target.matchedLen).toBe("Packing".length);
  });
});

// ---------------------------------------------------------------------------
// editNote handler
// ---------------------------------------------------------------------------

describe("editNote", () => {
  it("returns not-found when no match", async () => {
    const { ctx } = makeFakeContext(checklistTrip);
    const result = await editNote(ctx, {
      trip_key: "checklisttripkey",
      old_text: "xyz_no_match",
      new_text: "replacement",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("not found");
  });

  it("returns ambiguous list when multiple matches", async () => {
    const trip: TripPlan = {
      ...fresh(checklistTrip),
      itinerary: {
        sections: [
          {
            id: 1,
            type: "normal",
            mode: "placeList",
            heading: "Notes",
            date: null,
            blocks: [
              { id: 10, type: "note", text: { ops: [{ insert: "Book the restaurant early\n" }] } },
              { id: 11, type: "note", text: { ops: [{ insert: "Book tickets online\n" }] } },
            ],
          },
        ],
      },
    };
    const { ctx, submittedOps } = makeFakeContext(trip);
    const result = await editNote(ctx, {
      trip_key: "checklisttripkey",
      old_text: "book",
      new_text: "reserve",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("matches 2 notes");
    expect(submittedOps).toHaveLength(0);
  });

  it("edits a note block with rich-text op", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    const result = await editNote(ctx, {
      trip_key: "checklisttripkey",
      old_text: "sunscreen",
      new_text: "Neutrogena SPF 50",
    });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toContain("Updated note");
    expect(result.content[0]!.text).toContain("sunscreen");
    expect(result.content[0]!.text).toContain("Neutrogena SPF 50");
    expect(submittedOps).toHaveLength(1);
    const op = submittedOps[0]![0] as { t: string; o: unknown[] };
    expect(op.t).toBe("rich-text");
    const deltaOps = op.o as Array<Record<string, unknown>>;
    expect(deltaOps.some((d) => "delete" in d)).toBe(true);
    expect(deltaOps.some((d) => d.insert === "Neutrogena SPF 50")).toBe(true);
  });

  it("edits a checklist title with plain oi/od op", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    const result = await editNote(ctx, {
      trip_key: "checklisttripkey",
      old_text: "Packing list",
      new_text: "Pre-trip checklist",
    });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toContain("checklist title");
    expect(submittedOps).toHaveLength(1);
    const op = submittedOps[0]![0] as { od: unknown; oi: unknown };
    expect(op.od).toBe("Packing list");
    expect(op.oi).toBe("Pre-trip checklist");
  });

  it("edits a checklist item with rich-text op", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    const result = await editNote(ctx, {
      trip_key: "checklisttripkey",
      old_text: "Book tickets online",
      new_text: "Buy tickets at the gate",
    });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toContain("checklist item");
    expect(submittedOps).toHaveLength(1);
    const op = submittedOps[0]![0] as { t: string };
    expect(op.t).toBe("rich-text");
  });

  it("rejects cross-boundary match with clear error", async () => {
    const { ctx, submittedOps } = makeFakeContext(mixedBlocksTrip);
    // "Check out the Nakamise" spans two ops
    const result = await editNote(ctx, {
      trip_key: "hxziqupjjlmrfrxw",
      old_text: "Check out the Nakamise",
      new_text: "Visit the",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("formatting boundary");
    expect(submittedOps).toHaveLength(0);
  });

  it("respects day filter", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    const result = await editNote(ctx, {
      trip_key: "checklisttripkey",
      old_text: "sunscreen",
      new_text: "sunblock",
      day: "day 2",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("not found");
    expect(submittedOps).toHaveLength(0);
  });

  it("retains text before match (offset > 0)", async () => {
    const trip: TripPlan = {
      ...fresh(checklistTrip),
      itinerary: {
        sections: [
          {
            id: 1,
            type: "normal",
            mode: "dayPlan",
            heading: "",
            date: "2026-06-01",
            blocks: [{ id: 10, type: "note", text: { ops: [{ insert: "Please book early.\n" }] } }],
          },
        ],
      },
    };
    const { ctx, submittedOps } = makeFakeContext(trip);
    await editNote(ctx, {
      trip_key: "checklisttripkey",
      old_text: "book",
      new_text: "reserve",
    });
    expect(submittedOps).toHaveLength(1);
    const deltaOps = (submittedOps[0]![0] as { o: Array<Record<string, unknown>> }).o;
    // Should have a retain for "Please " prefix
    expect(deltaOps[0]).toMatchObject({ retain: "Please ".length });
    expect(deltaOps.some((d) => d.insert === "reserve")).toBe(true);
  });
});

describe("editNote filters", () => {
  const args = {
    trip_key: overlappingTextTrip.key,
    old_text: "Packing list",
    new_text: "Travel essentials",
  };
  const titleOp = {
    p: ["itinerary", "sections", 0, "blocks", 0, "title"],
    od: args.old_text,
    oi: args.new_text,
  };
  const replacementText = { ops: [{ insert: "Travel essentials\n" }] };

  it("lists all matching kinds and their locations without submitting an op", async () => {
    const { ctx, submittedOps, getSnapshot } = makeFakeContext(overlappingTextTrip);
    const result = await editNote(ctx, args);

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain(
      '  1. Checklist title: "Packing list" (in section "Trip Preparations")\n' +
        '  2. "Park Güell" annotation: "Packing list" (in day 2026-06-01)\n' +
        '  3. Note: "Packing list" (in section "Notes")',
    );
    expect(result.content[0]!.text).toContain("Narrow with 'target', 'section' or 'checklist'.");
    expect(submittedOps).toEqual([]);
    expect(getSnapshot()).toEqual(overlappingTextTrip);
  });

  it.each([
    { target: "checklist_title" },
    { checklist: "pAcKiNg" },
    { section: "trip preparations" },
    { section: "Trip Preparations", day: "day 1" },
  ] as const)("edits only the title with %j", async (filter) => {
    const { ctx, submittedOps, getSnapshot } = makeFakeContext(overlappingTextTrip);
    const result = await editNote(ctx, { ...args, ...filter });

    expect(result.isError).toBeUndefined();
    expect(submittedOps).toEqual([[titleOp]]);
    const expected = fresh(overlappingTextTrip);
    Object.assign(expected.itinerary.sections[0]!.blocks[0]!, { title: args.new_text });
    expect(getSnapshot()).toEqual(expected);
  });

  it.each([
    { filter: { target: "place_note" }, sectionIndex: 1 },
    { filter: { day: "day 1" }, sectionIndex: 1 },
    { filter: { target: "note" }, sectionIndex: 2 },
    { filter: { section: "Notes" }, sectionIndex: 2 },
  ] as const)(
    "edits only the matching rich text with $filter",
    async ({ filter, sectionIndex }) => {
      const { ctx, submittedOps, getSnapshot } = makeFakeContext(overlappingTextTrip);
      const result = await editNote(ctx, { ...args, ...filter });

      expect(result.isError).toBeUndefined();
      expect(submittedOps).toEqual([
        [
          {
            p: ["itinerary", "sections", sectionIndex, "blocks", 0, "text"],
            t: "rich-text",
            o: [{ delete: 12 }, { insert: "Travel essentials" }],
          },
        ],
      ]);
      const expected = fresh(overlappingTextTrip);
      Object.assign(expected.itinerary.sections[sectionIndex]!.blocks[0]!, {
        text: replacementText,
      });
      expect(getSnapshot()).toEqual(expected);
    },
  );

  it("limits item edits to the selected checklist", async () => {
    const { ctx, submittedOps, getSnapshot } = makeFakeContext(overlappingTextTrip);
    const result = await editNote(ctx, {
      ...args,
      old_text: "Bring ID",
      new_text: "Bring passport",
      checklist: "DAY",
      target: "checklist_item",
    });

    expect(result.isError).toBeUndefined();
    expect(submittedOps).toEqual([
      [
        {
          p: ["itinerary", "sections", 0, "blocks", 1, "items", 0, "text"],
          t: "rich-text",
          o: [{ delete: 8 }, { insert: "Bring passport" }],
        },
      ],
    ]);
    const expected = fresh(overlappingTextTrip);
    Object.assign(expected.itinerary.sections[0]!.blocks[1]!, {
      items: [{ id: 21, checked: true, text: { ops: [{ insert: "Bring passport\n" }] } }],
    });
    expect(getSnapshot()).toEqual(expected);
  });

  it("rejects an unknown section even when the day has a match", async () => {
    const { ctx, submittedOps, getSnapshot } = makeFakeContext(overlappingTextTrip);
    const result = await editNote(ctx, { ...args, section: "Unknown", day: "day 1" });

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe("Section 'Unknown' not found");
    expect(submittedOps).toEqual([]);
    expect(getSnapshot()).toEqual(overlappingTextTrip);
  });

  it("rejects an ambiguous section name", async () => {
    const trip = fresh(overlappingTextTrip);
    trip.itinerary.sections[0]!.heading = "Notes";
    const { ctx, submittedOps, getSnapshot } = makeFakeContext(trip);
    const result = await editNote(ctx, { ...args, section: "Notes" });

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('Section "Notes" matches 2 sections.');
    expect(submittedOps).toEqual([]);
    expect(getSnapshot()).toEqual(trip);
  });
});

// ---------------------------------------------------------------------------
// Place-ref normalization (Feature 3) — tested via resolvePlaceRef
// ---------------------------------------------------------------------------

describe("place-ref punctuation normalization", () => {
  it("matches hyphenated canonical name against unhyphenated ref", async () => {
    const { resolvePlaceRef } = await import("../../src/resolvers/place-ref.ts");
    const trip: TripPlan = {
      ...fresh(checklistTrip),
      itinerary: {
        sections: [
          {
            id: 1,
            type: "normal",
            mode: "dayPlan",
            heading: "",
            date: "2026-06-01",
            blocks: [
              {
                id: 1,
                type: "place",
                place: {
                  name: "Roppongi Hills - Tokyo City View",
                  place_id: "ChIJabc",
                  geometry: { location: { lat: 35.66, lng: 139.73 } },
                },
              },
            ],
          },
        ],
      },
    };
    const result = resolvePlaceRef(trip, "Roppongi Hills Tokyo City View");
    expect(result.kind).toBe("unique");
  });

  it("still matches exact hyphenated name", async () => {
    const { resolvePlaceRef } = await import("../../src/resolvers/place-ref.ts");
    const trip: TripPlan = {
      ...fresh(checklistTrip),
      itinerary: {
        sections: [
          {
            id: 1,
            type: "normal",
            mode: "dayPlan",
            heading: "",
            date: "2026-06-01",
            blocks: [
              {
                id: 1,
                type: "place",
                place: {
                  name: "Roppongi Hills - Tokyo City View",
                  place_id: "ChIJabc",
                  geometry: { location: { lat: 35.66, lng: 139.73 } },
                },
              },
            ],
          },
        ],
      },
    };
    const result = resolvePlaceRef(trip, "Roppongi Hills - Tokyo City View");
    expect(result.kind).toBe("unique");
  });
});

describe("editNote checklist item previews", () => {
  it("names the parent checklist for identical items and hints at the checklist filter", async () => {
    const { ctx, submittedOps } = makeFakeContext(overlappingTextTrip);
    const result = await editNote(ctx, {
      trip_key: overlappingTextTrip.key,
      old_text: "Bring ID",
      new_text: "Bring passport",
      target: "checklist_item",
    });
    expect(result.isError).toBe(true);
    const text = result.content[0]!.text;
    expect(text).toContain(
      'Checklist item: "Bring ID" (in "Packing list" checklist, section "Trip Preparations")',
    );
    expect(text).toContain(
      'Checklist item: "Bring ID" (in "Day bag: Bring ID" checklist, section "Trip Preparations")',
    );
    expect(submittedOps).toEqual([]);
  });
});

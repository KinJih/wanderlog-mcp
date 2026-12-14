// Adapted from lgf2111/wanderlog-mcp commit 796ee53 (MIT).
import { describe, expect, it } from "vitest";
import { removeChecklist } from "../../src/tools/remove-checklist.ts";
import { checklistTrip } from "../fixtures/checklist-trip.ts";
import { mockBookingContext } from "./helpers/booking-fixtures.ts";

describe("removeChecklist", () => {
  it("deletes only the exact title on the requested day, ignoring case and outer spaces", async () => {
    const { ctx, entry, submit } = mockBookingContext(checklistTrip);
    entry.snapshot.itinerary.sections[3]!.blocks.push({
      id: 42,
      type: "checklist",
      title: " Packing list ",
      items: [],
    });
    const result = await removeChecklist(ctx, {
      trip_key: "k",
      checklist: " PACKING list ",
      day: "day 2",
    });
    expect(result.isError).toBeUndefined();
    expect(submit).toHaveBeenCalledExactlyOnceWith([
      { p: ["itinerary", "sections", 3, "blocks", 0], ld: expect.objectContaining({ id: 42 }) },
    ]);
    expect(entry.snapshot.itinerary.sections[3]!.blocks).toEqual([]);
  });

  it("deletes an untitled checklist by ID", async () => {
    const { ctx, entry } = mockBookingContext(checklistTrip);
    const result = await removeChecklist(ctx, { trip_key: "k", checklist: "id:60004" });
    expect(result.isError).toBeUndefined();
    expect(entry.snapshot.itinerary.sections[4]!.blocks).toEqual([]);
  });

  it.each(["Packing", "Book tickets online", "   "])("refuses %j as a title", async (checklist) => {
    const { ctx, submit } = mockBookingContext(checklistTrip);
    const result = await removeChecklist(ctx, { trip_key: "k", checklist });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("not found");
    expect(submit).not.toHaveBeenCalled();
  });

  it("lists every ambiguous match without submitting", async () => {
    const { ctx, entry, submit } = mockBookingContext(checklistTrip);
    entry.snapshot.itinerary.sections[0]!.blocks.push({
      id: 42,
      type: "checklist",
      title: "packing LIST",
      items: [],
    });
    const result = await removeChecklist(ctx, { trip_key: "k", checklist: "Packing list" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/ambiguous.*id:42.*id:60003/s);
    expect(submit).not.toHaveBeenCalled();
  });

  it("lists only checklists in scope when the ID is outside the day", async () => {
    const { ctx, submit } = mockBookingContext(checklistTrip);
    const result = await removeChecklist(ctx, {
      trip_key: "k",
      checklist: "id:60004",
      day: "day 1",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/not found.*Packing list.*id:60003/s);
    expect(result.content[0]!.text).not.toContain("untitled");
    expect(submit).not.toHaveBeenCalled();
  });
});

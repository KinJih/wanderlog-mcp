import { expect, it, vi } from "vitest";
import { formatBlockLine } from "../../src/formatters/trip-summary.ts";
import { removeChecklistItem, reorderChecklistItems } from "../../src/tools/checklist-items.ts";
import { getTravelTimes } from "../../src/tools/get-travel-times.ts";
import { listMembers } from "../../src/tools/list-members.ts";
import { reorderPlaces } from "../../src/tools/reorder-places.ts";
import { setTravelMode } from "../../src/tools/set-travel-mode.ts";
import type { ChecklistBlock, PlaceBlock } from "../../src/types.ts";
import { bookingTrip, mockBookingContext, place } from "./helpers/booking-fixtures.ts";

const packing: ChecklistBlock = {
  id: 1,
  title: "Packing",
  type: "checklist",
  items: [
    {
      id: 50,
      checked: true,
      text: { ops: [{ insert: "Passport\n", attributes: { bold: true } }] },
    },
    { id: 51, checked: false, text: { ops: [{ insert: "Hat\n" }] } },
  ],
};
const itemArgs = { trip_key: "k", checklist: "packing", item: "passport" };
const setupList = (block = packing) =>
  mockBookingContext(bookingTrip({ type: "normal", blocks: [block] }));

it("moves the intact item, skips no-op moves, and removes only that item", async () => {
  const { ctx, entry, submit } = setupList();
  const args = { ...itemArgs, position: 2 };
  expect((await reorderChecklistItems(ctx, args)).isError).toBeUndefined();
  expect(entry.snapshot.itinerary.sections[0]!.blocks[0]).toEqual({
    ...packing,
    items: [...packing.items].reverse(),
  });
  await reorderChecklistItems(ctx, args);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(
    (await removeChecklistItem(ctx, { ...itemArgs, checklist: "id:1" })).isError,
  ).toBeUndefined();
  expect(entry.snapshot.itinerary.sections[0]!.blocks[0]).toEqual({
    ...packing,
    items: packing.items.slice(1),
  });
  await removeChecklistItem(ctx, { ...itemArgs, item: "Hat" });
  expect(entry.snapshot.itinerary.sections[0]!.blocks[0]).toEqual({ ...packing, items: [] });
});
it("rejects partial matches, invalid positions and unresolved duplicates", async () => {
  const { ctx, submit, entry } = setupList({
    ...packing,
    items: [...packing.items, { ...packing.items[0]!, id: 52 }],
  });
  expect((await removeChecklistItem(ctx, itemArgs)).content[0]!.text).toContain("1, 3");
  expect((await removeChecklistItem(ctx, { ...itemArgs, item: "pass" })).isError).toBe(true);
  expect((await removeChecklistItem(ctx, { ...itemArgs, item_position: 2 })).isError).toBe(true);
  expect(
    (await reorderChecklistItems(ctx, { ...itemArgs, item_position: 3, position: 4 })).isError,
  ).toBe(true);
  expect(submit).not.toHaveBeenCalled();
  expect(
    (await removeChecklistItem(ctx, { ...itemArgs, item_position: 3 })).isError,
  ).toBeUndefined();
  expect(entry.snapshot.itinerary.sections[0]!.blocks[0]).toEqual(packing);
});
it("requires a position when checklist items have the same displayed whitespace", async () => {
  const first = { id: 50, checked: true, text: { ops: [{ insert: "Pack\nhat\n" }] } };
  const second = { id: 51, checked: false, text: { ops: [{ insert: "Pack hat\n" }] } };
  const list = { ...packing, items: [first, second] };
  expect(formatBlockLine(list, "detailed")?.match(/Pack hat/g)).toHaveLength(2);
  const { ctx, entry, submit } = setupList(list);
  const args = { ...itemArgs, item: "Pack hat" };
  expect((await removeChecklistItem(ctx, args)).content[0]!.text).toContain("item_position (1, 2)");
  expect((await reorderChecklistItems(ctx, { ...args, position: 1 })).isError).toBe(true);
  expect(submit).not.toHaveBeenCalled();

  const move = { ...args, item: " PACK\t  hat ", item_position: 1, position: 2 };
  expect((await reorderChecklistItems(ctx, move)).isError).toBeUndefined();
  expect(entry.snapshot.itinerary.sections[0]!.blocks[0]).toEqual({
    ...list,
    items: [second, first],
  });
  expect((await removeChecklistItem(ctx, { ...args, item_position: 2 })).isError).toBeUndefined();
  expect(entry.snapshot.itinerary.sections[0]!.blocks[0]).toEqual({ ...list, items: [second] });
});

it("rejects unverifiable checklist edits after a concurrent change", async () => {
  const { ctx, refreshAfterSubmit } = setupList();
  refreshAfterSubmit((saved) => {
    saved.itinerary.sections[0]!.blocks = [];
  });
  expect((await removeChecklistItem(ctx, itemArgs)).isError).toBe(true);
});

const start: PlaceBlock = { id: 5, type: "place", place: place("Station") };
const end: PlaceBlock = { id: 6, type: "place", place: place("Museum"), travelMode: null };
function setupDay(...blocks: PlaceBlock[]) {
  const trip = bookingTrip({ type: "normal", blocks });
  Object.assign(trip.itinerary.sections[0]!, { mode: "dayPlan", date: "2026-05-04" });
  return mockBookingContext(trip);
}
const walk = { trip_key: "k", day: "day 1", place_ref: "Museum", mode: "walking" } as const;

it("saves the destination mode, uses it for travel times and clears it", async () => {
  const { ctx, submit, entry } = setupDay(start, end);
  expect((await setTravelMode(ctx, walk)).isError).toBeUndefined();
  expect(entry.snapshot.itinerary.sections[0]!.blocks).toEqual([
    start,
    { ...end, travelMode: "walking" },
  ]);
  expect(formatBlockLine(entry.snapshot.itinerary.sections[0]!.blocks[1]!, "detailed")).toContain(
    "walking",
  );
  ctx.rest.getTripResources = vi.fn(async () => ({
    distancesBetweenPlaces: {
      '["Station","Museum","walking"]': { route: { duration: { value: 300, text: "5 min" } } },
    },
  }));
  const times = await getTravelTimes(ctx, { trip_key: "k", day: walk.day });
  expect(times.content[0]!.text).toContain("Station → Museum (walking)");
  expect(times.content[0]!.text).toContain("5 min");
  await setTravelMode(ctx, walk);
  expect(submit).toHaveBeenCalledTimes(1);
  await setTravelMode(ctx, { ...walk, mode: "default" });
  expect(entry.snapshot.itinerary.sections[0]!.blocks).toEqual([start, end]);
});
it("requires clarification when a literal stop name conflicts with an ordinal", async () => {
  const park = { ...start, place: place("Park Avenue") };
  const first = { ...end, place: place("First Avenue") };
  const { ctx, submit, entry } = setupDay(park, first);
  const result = await setTravelMode(ctx, { ...walk, place_ref: "First Avenue" });
  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toContain("Park Avenue");
  expect(result.content[0]!.text).toContain("First Avenue");
  expect(submit).not.toHaveBeenCalled();
  expect(
    (await setTravelMode(ctx, { ...walk, place_ref: "1st First Avenue" })).isError,
  ).toBeUndefined();
  expect(entry.snapshot.itinerary.sections[0]!.blocks).toEqual([
    park,
    { ...first, travelMode: "walking" },
  ]);
});

it("also refuses to reorder a stop when its full name and ordinal disagree", async () => {
  const { ctx, submit } = setupDay(
    { ...start, place: place("Park Avenue") },
    { ...end, place: place("First Avenue") },
  );
  const result = await reorderPlaces(ctx, {
    trip_key: "k",
    day: walk.day,
    place_ref: "First Avenue",
    position: 2,
  });
  expect(result.isError).toBe(true);
  expect(submit).not.toHaveBeenCalled();
});

it.each(["First Avenue", "2nd Avenue", "Last Avenue"])(
  "accepts an unambiguous literal destination %s",
  async (name) => {
    const stop = { ...end, place: place(name) };
    const { ctx, entry } = setupDay(start, stop);
    expect((await setTravelMode(ctx, { ...walk, place_ref: name })).isError).toBeUndefined();
    expect(entry.snapshot.itinerary.sections[0]!.blocks).toEqual([
      start,
      { ...stop, travelMode: "walking" },
    ]);
  },
);

it("rejects ambiguous stops and stale travel mode writes", async () => {
  const { ctx, submit, refreshAfterSubmit } = setupDay(start, end, { ...end, id: 7 });
  expect((await setTravelMode(ctx, walk)).isError).toBe(true);
  expect(submit).not.toHaveBeenCalled();
  refreshAfterSubmit((saved) => {
    saved.itinerary.sections[0]!.blocks.pop();
  });
  expect((await setTravelMode(ctx, { ...walk, place_ref: "2nd Museum" })).isError).toBe(true);
  expect(submit).toHaveBeenCalledTimes(1);
});

it("deduplicates registered members and excludes unrelated fields from the roster", async () => {
  const trip = bookingTrip();
  const alex = { id: 3, username: "alex1", name: "Alex\nLee", email: "private@example.org" };
  trip.contributors = [alex];
  trip.editors = [alex, { id: 4, username: "alex2", name: "Alex Lee" }];
  const { ctx, submit } = mockBookingContext(trip);
  const result = await listMembers(ctx, { trip_key: "k" });
  expect(result.content[0]!.text).toBe(
    "Registered trip members (2)\n- Alex Lee (alex1)\n- Alex Lee (alex2)",
  );
  expect(submit).not.toHaveBeenCalled();
});

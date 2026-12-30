import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../../src/server.ts";
import { expect, it, vi } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { WanderlogAuthError, WanderlogError, WanderlogNetworkError } from "../../src/errors.ts";
import { annotatePlace, batchAnnotatePlaces } from "../../src/tools/annotate-place.ts";
import { createTrip } from "../../src/tools/create-trip.ts";
import { deltaPlainText } from "../../src/rich-text.ts";
import { formatBlockLine } from "../../src/formatters/trip-summary.ts";
import {
  editChecklistItem,
  removeChecklistItem,
  reorderChecklistItems,
} from "../../src/tools/checklist-items.ts";
import { getTravelTimes } from "../../src/tools/get-travel-times.ts";
import { listMembers } from "../../src/tools/list-members.ts";
import { reorderPlaces } from "../../src/tools/reorder-places.ts";
import { setTravelMode } from "../../src/tools/set-travel-mode.ts";
import { RestClient } from "../../src/transport/rest.ts";
import type { ChecklistBlock, PlaceBlock } from "../../src/types.ts";
import { bookingTrip, mockBookingContext, place } from "./helpers/booking-fixtures.ts";

it("treats a null create acknowledgement as unconfirmed over MCP", async () => {
  const rest = new RestClient({
    baseUrl: "https://wanderlog.test",
    wsBaseUrl: "wss://wanderlog.test",
    cookieHeader: "connect.sid=test",
    userAgent: "test",
  });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ data: [{ id: 1, name: "Taipei" }] }))
    .mockResolvedValueOnce(Response.json(null));
  vi.stubGlobal("fetch", fetch);
  const server = buildServer({ rest, authenticated: true } as AppContext);
  const client = new Client({ name: "create-trip-contract", version: "1" });
  try {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    const result = await client.callTool({
      name: "wanderlog_create_trip",
      arguments: { destination: "Taipei", start_date: "2027-01-01", end_date: "2027-01-02" },
    });
    expect(result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("Check your trip list") }],
    });
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(["GET", "POST"]);
  } finally {
    await client.close();
    await server.close();
    vi.unstubAllGlobals();
  }
});

it.each([
  new WanderlogNetworkError("Interrupted"),
  new WanderlogError("Upstream unavailable", "upstream_error"),
  new WanderlogError("Unreadable response", "parse_error"),
  new WanderlogError("Unexpected status", "unexpected_status"),
])("checks the trip list after an ambiguous create POST ($code)", async (error) => {
  const post = vi.fn().mockRejectedValue(error);
  const geoAutocomplete = vi.fn().mockResolvedValue([{ id: 1, name: "Taipei" }]);
  const ctx = { rest: { geoAutocomplete, createTrip: post } } as unknown as AppContext;
  const args = { destination: "Taipei", start_date: "2027-01-01", end_date: "2027-01-02" };
  const result = await createTrip(ctx, args);
  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toContain("wanderlog_list_trips before retrying");
  expect(post).toHaveBeenCalledTimes(1);

  geoAutocomplete.mockRejectedValueOnce(error);
  const preflight = await createTrip(ctx, args);
  expect(preflight.content[0]!.text).toBe(error.toUserMessage());
  expect(post).toHaveBeenCalledTimes(1);

  const authError = new WanderlogAuthError();
  post.mockRejectedValueOnce(authError);
  const denied = await createTrip(ctx, args);
  expect(denied.content[0]!.text).toBe(authError.toUserMessage());
  expect(post).toHaveBeenCalledTimes(2);
});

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

it("replaces exactly one repeated item, retaining its check, ID and metadata", async () => {
  const original = { ...packing.items[0]!, id: 57, custom: "keep" };
  const { ctx, submit, entry } = setupList({ ...packing, items: [...packing.items, original] });
  const edit = { ...itemArgs, new_text: "**Boarding** pass" };
  expect((await editChecklistItem(ctx, edit)).isError).toBe(true);
  expect((await editChecklistItem(ctx, { ...edit, item_position: 2 })).isError).toBe(true);
  expect(submit).not.toHaveBeenCalled();
  expect((await editChecklistItem(ctx, { ...edit, item_position: 3 })).isError).toBeFalsy();
  const current = entry.snapshot.itinerary.sections[0]!.blocks[0] as ChecklistBlock;
  expect(current.items.slice(0, 2)).toEqual(packing.items);
  expect(current.items[2]).toMatchObject({ id: 57, checked: true, custom: "keep" });
  expect(deltaPlainText(current.items[2]!.text)).toBe("Boarding pass\n");
  expect(current.items[2]!.text!.ops![0]!.attributes).toMatchObject({ bold: true });
});
it("refuses blank replacements, and flags a concurrent change to the checkbox", async () => {
  const { ctx, submit, refreshAfterSubmit } = setupList();
  expect((await editChecklistItem(ctx, { ...itemArgs, new_text: "  " })).isError).toBe(true);
  expect(submit).not.toHaveBeenCalled();
  refreshAfterSubmit((t) => {
    (t.itinerary.sections[0]!.blocks[0] as ChecklistBlock).items[0]!.checked = false;
  });
  expect((await editChecklistItem(ctx, { ...itemArgs, new_text: "Updated" })).isError).toBe(true);
});
const visit = { trip_key: "k", place: "Museum", duration_minutes: 90 };
it("uses an existing start and only changes the departure clock", async () => {
  const { ctx, entry, submit } = setupDay({ ...end, startTime: "10:05", endTime: "10:10" });
  expect((await annotatePlace(ctx, visit)).isError).toBeFalsy();
  expect(entry.snapshot.itinerary.sections[0]!.blocks[0]).toEqual({
    ...end,
    startTime: "10:05",
    endTime: "11:35",
  });
  expect(submit.mock.calls[0]![0]).toHaveLength(1);
});
it("requires explicit consent to cross midnight", async () => {
  const { ctx, entry, submit } = setupDay(end);
  const request = { ...visit, start_time: "23:45" };
  expect((await annotatePlace(ctx, request)).isError).toBe(true);
  expect(submit).not.toHaveBeenCalled();
  expect((await annotatePlace(ctx, { ...request, overnight: true })).isError).toBeFalsy();
  expect(entry.snapshot.itinerary.sections[0]!.blocks[0]).toMatchObject({
    startTime: "23:45",
    endTime: "01:15",
  });
});
it.each([
  {},
  { start_time: "10:00", end_time: "11:00" },
  { start_time: "10:00", duration_minutes: 0 },
  { start_time: "10:00", duration_minutes: 1.5 },
  { start_time: "10:00", duration_minutes: 1440 },
])("rejects invalid visit times %j without writing notes", async (change) => {
  const { ctx, submit } = setupDay(end);
  expect(
    (await annotatePlace(ctx, { ...visit, note: "Should not be saved", ...change })).isError,
  ).toBe(true);
  expect(submit).not.toHaveBeenCalled();
});

it.each(["First Avenue", "First Avenue on day 1"])(
  "does not apply a duration to an ambiguous ordinal %s",
  async (ref) => {
    const { ctx, submit } = setupDay(
      { ...start, place: place("Main Avenue") },
      { ...end, place: place("First Avenue") },
    );
    expect(
      (await annotatePlace(ctx, { ...visit, place: ref, start_time: "10:00" })).content[0]!.text,
    ).toContain("Multiple");
    expect(submit).not.toHaveBeenCalled();
  },
);
it("does not time a hotel even when its booking object is missing", async () => {
  const { ctx, submit, entry } = setupDay(end);
  entry.snapshot.itinerary.sections[0]!.type = "hotels";
  expect((await annotatePlace(ctx, { ...visit, start_time: "10:00" })).isError).toBe(true);
  expect(submit).not.toHaveBeenCalled();
});
it("uses listed day numbers for items and durations and rejects repeated dates", async () => {
  const { ctx, entry, submit } = setupDay(end);
  const sections = entry.snapshot.itinerary.sections;
  const day = sections[0]!;
  day.blocks.push(structuredClone(packing));
  sections.unshift({ ...day, id: 101, date: null, blocks: [] });
  sections.push({
    ...day,
    id: 102,
    blocks: [
      { ...end, id: 103 },
      { ...packing, id: 104 },
    ],
  });
  const change = { ...itemArgs, new_text: "Changed", day: "2026-05-04" };
  expect((await editChecklistItem(ctx, change)).isError).toBe(true);
  expect(submit).not.toHaveBeenCalled();
  expect((await editChecklistItem(ctx, { ...change, day: "day 2" })).isError).toBeFalsy();
  expect(
    (await annotatePlace(ctx, { ...visit, place: "Museum on day 2", start_time: "10:00" })).isError,
  ).toBeFalsy();
  const blocks = entry.snapshot.itinerary.sections[1]!.blocks;
  expect(blocks[0]).toMatchObject({ endTime: "11:30" });
  expect(deltaPlainText((blocks[1] as ChecklistBlock).items[0]!.text).trim()).toBe("Changed");
});

const batch = {
  trip_key: "k",
  edits: [
    { place: "Station", note: "**Platform 2**", start_time: "09:00" },
    { place: "Museum", append_note: "Tickets", duration_minutes: 45 },
  ],
};
it("previews computed times then submits all place edits together", async () => {
  const { ctx, entry, submit } = setupDay(start, {
    ...end,
    startTime: "10:15",
    text: { ops: [{ insert: "Book\n" }] },
  });
  const before = structuredClone(entry.snapshot);
  const preview = await batchAnnotatePlaces(ctx, { ...batch, preview: true });
  expect(preview.content[0]!.text).toContain("11:00");
  expect(entry.snapshot).toEqual(before);
  expect(submit).not.toHaveBeenCalled();
  const result = await batchAnnotatePlaces(ctx, batch);
  expect(result.content[0]!.text).toContain("Updated 2");
  expect(submit).toHaveBeenCalledTimes(1);
  const visits = entry.snapshot.itinerary.sections[0]!.blocks as PlaceBlock[];
  expect(visits[0]).toMatchObject({ startTime: "09:00" });
  expect(visits[0]!.text!.ops![0]!.attributes).toMatchObject({ bold: true });
  expect(visits[1]).toMatchObject({ endTime: "11:00", travelMode: null });
  expect(deltaPlainText(visits[1]!.text!)).toBe("Book Tickets\n");
});
it.each([
  { place: "Missing", note: "x" },
  { place: "Station on day 1", note: "x" },
  { place: "Museum", start_time: "24:30" },
  { place: "Museum", note: "x", append_note: "y" },
  { place: "Museum", start_time: "23:30", duration_minutes: 45 },
  { place: "Museum" },
])("rejects the whole batch for invalid edit %j", async (edit) => {
  const { ctx, submit } = setupDay(start, end);
  expect(
    (await batchAnnotatePlaces(ctx, { ...batch, edits: [batch.edits[0]!, edit] })).isError,
  ).toBe(true);
  expect(submit).not.toHaveBeenCalled();
});
it("rejects ambiguous names and duplicate block IDs before submission", async () => {
  for (const blocks of [
    [start, end, { ...end, id: 7 }],
    [start, { ...end, id: start.id }],
  ]) {
    const { ctx, submit } = setupDay(...blocks);
    expect(
      (
        await batchAnnotatePlaces(ctx, {
          trip_key: "k",
          edits: [batch.edits[0]!, { place: "Museum", note: "x" }],
        })
      ).isError,
    ).toBe(true);
    expect(submit).not.toHaveBeenCalled();
  }
});
it("verifies every batch edit after a concurrent change without resubmitting", async () => {
  const { ctx, submit, refreshAfterSubmit } = setupDay(start, { ...end, startTime: "10:15" });
  refreshAfterSubmit((saved) => {
    (saved.itinerary.sections[0]!.blocks[1] as PlaceBlock).endTime = "15:00";
  });
  expect((await batchAnnotatePlaces(ctx, batch)).isError).toBe(true);
  expect(submit).toHaveBeenCalledTimes(1);
});

it("keeps an image-only note when appending and verifies the final Markdown list item", async () => {
  const image = { insert: { image: "test-image" } };
  const { ctx, entry, submit } = setupDay(start, {
    ...end,
    text: { ops: [image, { insert: "\n" }] },
  });
  const result = await batchAnnotatePlaces(ctx, {
    trip_key: "k",
    edits: [
      { place: "Station", note: "- Passport\n- Tickets" },
      { place: "Museum", append_note: "Map" },
    ],
  });
  expect(result.isError).toBeFalsy();
  expect(submit).toHaveBeenCalledTimes(1);
  const blocks = entry.snapshot.itinerary.sections[0]!.blocks as PlaceBlock[];
  expect(blocks[0]!.text!.ops!.at(-1)).toMatchObject({ attributes: { list: "bullet" } });
  expect(blocks[1]!.text!.ops).toEqual([image, { insert: "Map\n" }]);
});

it("verifies an append after multiple trailing newlines", async () => {
  const { ctx, entry } = setupDay({ ...end, text: { ops: [{ insert: "Book\n\n" }] } });
  const result = await annotatePlace(ctx, {
    trip_key: "k",
    place: "Museum",
    append_note: "Tickets",
  });
  expect(result.isError).toBeFalsy();
  expect(
    deltaPlainText((entry.snapshot.itinerary.sections[0]!.blocks[0] as PlaceBlock).text),
  ).toContain("Tickets");
});

it("rejects unknown preview flags before the MCP handler can write", async () => {
  const { ctx, submit } = setupDay(start);
  ctx.authenticated = true;
  const server = buildServer(ctx);
  const client = new Client({ name: "batch-test", version: "1.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  try {
    const name = "wanderlog_batch_annotate_places";
    const args = { trip_key: "k", edits: [{ place: "Station", note: "Changed" }] };
    for (const flag of ["dry_run", "preview_only"]) {
      const input = { ...args, [flag]: true };
      expect((await batchAnnotatePlaces(ctx, input)).isError).toBe(true);
      expect((await client.callTool({ name, arguments: input })).isError).toBe(true);
    }
    expect(
      (await client.callTool({ name, arguments: { ...args, preview: true } })).isError,
    ).toBeFalsy();
    expect(submit).not.toHaveBeenCalled();
    expect((await client.callTool({ name, arguments: args })).isError).toBeFalsy();
    expect(submit).toHaveBeenCalledTimes(1);
  } finally {
    await client.close();
    await server.close();
  }
});

it("reports an acknowledged write when a concurrent edit invalidates the time range", async () => {
  const { ctx, submit, refreshAfterSubmit } = setupDay({ ...end, endTime: "12:00" });
  refreshAfterSubmit((saved) => {
    (saved.itinerary.sections[0]!.blocks[0] as PlaceBlock).endTime = "09:00";
  });
  const result = await batchAnnotatePlaces(ctx, {
    trip_key: "k",
    edits: [{ place: "Museum", start_time: "10:00" }],
  });
  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toContain("saved the write");
  expect(result.content[0]!.text).toContain("before retrying");
  expect(submit).toHaveBeenCalledTimes(1);
});

it("does not match a place from another list with the same section ID", async () => {
  const trip = bookingTrip({ type: "normal", blocks: [] }, { type: "normal", blocks: [end] });
  Object.assign(trip.itinerary.sections[0]!, { heading: "Culture", id: 1 });
  Object.assign(trip.itinerary.sections[1]!, { heading: "History", id: 1 });
  const { ctx, submit } = mockBookingContext(trip);
  const edit = (place: string) =>
    batchAnnotatePlaces(ctx, { trip_key: "k", edits: [{ place, note: "Changed" }] });
  expect((await edit("Museum in Culture")).isError).toBe(true);
  expect(submit).not.toHaveBeenCalled();
  expect((await edit("Museum in History")).isError).toBeFalsy();
  expect(submit).toHaveBeenCalledTimes(1);
});

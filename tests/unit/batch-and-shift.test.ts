import { it, expect, vi } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import { batchAddPlaces } from "../../src/tools/batch-add-places.ts";
import { shiftTripDates } from "../../src/tools/shift-trip-dates.ts";
import { checklistTrip } from "../fixtures/checklist-trip.ts";

function setup(remoteEdit?: (trip: typeof checklistTrip) => void) {
  const entry = { snapshot: structuredClone(checklistTrip), version: 1 };
  const submit = vi.fn(async (ops: Json0Op[]) => {
    client.version++;
    if (remoteEdit) {
      entry.snapshot = applyOp(entry.snapshot, ops);
      remoteEdit(entry.snapshot);
      entry.version = ++client.version;
    }
  });
  const client = { isSubscribed: true, version: 1, submit };
  const rest = {
    searchPlacesAutocomplete: vi.fn(async () => [{ place_id: "one" }]),
    getPlaceDetails: async (place_id: string) => ({ name: place_id.toUpperCase(), place_id }),
    getPlacePhotos: vi.fn(async () => ["pic"]),
  };
  const ctx = {
    userId: 5,
    rest,
    pool: { get: () => client },
    tripCache: {
      getEntry: async () => entry,
      invalidate: vi.fn(),
      applyLocalOp: (_key: string, ops: Json0Op[], version: number) => {
        entry.snapshot = applyOp(entry.snapshot, ops);
        entry.version = version;
      },
    },
  } as unknown as AppContext;
  return { ctx, submit, entry, rest, sections: entry.snapshot.itinerary.sections };
}
const write = { trip_key: "T", preview: false };
const places = [
  {
    place: "one",
    day: "day 1",
    start_time: "23:00",
    end_time: "01:00",
    overnight: true,
    note: "late",
  },
  { place_id: "two" },
  { place_id: "three", day: "2026-06-01" },
];

it("previews the resolved destinations and details without writing", async () => {
  const { ctx, submit, rest } = setup();
  const result = await batchAddPlaces(ctx, { trip_key: "T", places });
  expect(result.content[0]!.text).toMatch(/ONE.*2026-06-01.*23:00–01:00.*late/);
  expect(result.content[0]!.text).toContain("Places to visit");
  expect(submit).not.toHaveBeenCalled();
  expect(rest.getPlacePhotos).not.toHaveBeenCalled();
});

it("appends in input order with one submission across destinations", async () => {
  const { ctx, submit, entry, sections } = setup();
  expect((await batchAddPlaces(ctx, { ...write, places })).isError).toBeUndefined();
  expect(submit).toHaveBeenCalledOnce();
  const after = entry.snapshot.itinerary.sections;
  expect(after[1]!.blocks.at(-1)).toMatchObject({ place: { name: "TWO" } });
  const day = after[2]!.blocks;
  expect(day.slice(0, -2)).toEqual(sections[2]!.blocks);
  expect(day.at(-2)).toMatchObject({
    place: { name: "ONE" },
    startTime: "23:00",
    endTime: "01:00",
    imageKeys: ["pic"],
  });
  expect(JSON.stringify(day.at(-2))).toContain("late");
  expect(day.at(-1)).toMatchObject({ place: { name: "THREE" } });
});

it.each([
  { place: "ambiguous" },
  { place_id: "bad", day: "day 9" },
  { place_id: "bad", start_time: "25:00" },
  { place_id: "bad", end_time: "12:00" },
  { place: "one", place_id: "two" },
])("rejects the entire batch for %j", async (item) => {
  const { ctx, submit, rest } = setup();
  rest.searchPlacesAutocomplete.mockResolvedValue([{ place_id: "a" }, { place_id: "b" }]);
  expect(
    (await batchAddPlaces(ctx, { ...write, places: [{ place_id: "ok" }, item] })).isError,
  ).toBe(true);
  expect(submit).not.toHaveBeenCalled();
});

it("rejects stale positions after a concurrent edit", async () => {
  const { ctx, entry, submit, rest } = setup();
  rest.getPlacePhotos.mockImplementationOnce(async () => {
    entry.version++;
    return [];
  });
  expect((await batchAddPlaces(ctx, { ...write, places })).isError).toBe(true);
  expect(submit).not.toHaveBeenCalled();
});

it("shifts only calendar fields and round trips all booking types", async () => {
  const { ctx, entry, submit, sections } = setup();
  const blocks = sections[1]!.blocks;
  blocks.push({
    id: 1,
    type: "place",
    place: { name: "Inn", place_id: "inn" },
    hotel: {
      checkIn: "2024-02-28",
      checkOut: "2024-02-29",
      travelerNames: ["A"],
      confirmationNumber: "abc",
    },
    startTime: "2024-02-28T23:00-08:00",
  });
  for (const type of ["flight", "ferry", "bus", "train"] as const) {
    blocks.push({
      id: blocks.length,
      type,
      depart: { date: "2025-12-31", time: "23:45" },
      arrive: { date: "2026-01-01" },
    });
  }
  blocks.push(
    { id: 10, type: "rentalCar", pickUp: { date: "2024-03-31" }, dropOff: { date: "2024-04-01" } },
    { id: 11, type: "train", depart: null, arrive: { date: "2024-02-29" } },
  );
  const before = structuredClone(entry.snapshot);
  const preview = await shiftTripDates(ctx, { trip_key: "T", days: 1 });
  expect(preview.content[0]!.text).toContain("2024-02-28 → 2024-02-29");
  expect(preview.content[0]!.text).toContain("Actual reservations are unchanged");
  expect(submit).not.toHaveBeenCalled();
  expect(entry.snapshot).toEqual(before);
  expect((await shiftTripDates(ctx, { ...write, days: 1 })).isError).toBeUndefined();
  expect(submit).toHaveBeenCalledOnce();
  expect(entry.snapshot).toMatchObject({ startDate: "2026-06-02", endDate: "2026-06-05", days: 4 });
  const after = entry.snapshot.itinerary.sections;
  expect(after[2]).toEqual({ ...sections[2], date: "2026-06-02" });
  const changed = after[1]!.blocks;
  expect(changed[1]).toMatchObject({
    hotel: { checkIn: "2024-02-29", checkOut: "2024-03-01" },
    startTime: "2024-02-29T23:00-08:00",
  });
  for (const leg of changed.slice(2, 6))
    expect(leg).toMatchObject({
      depart: { date: "2026-01-01", time: "23:45" },
      arrive: { date: "2026-01-02" },
    });
  expect(changed[6]).toMatchObject({
    pickUp: { date: "2024-04-01" },
    dropOff: { date: "2024-04-02" },
  });
  expect(changed[7]).toMatchObject({ depart: null, arrive: { date: "2024-03-01" } });
  await shiftTripDates(ctx, { ...write, days: -1 });
  expect(entry.snapshot).toEqual(before);
});
it.each([0, 1.5, 1e8])("rejects invalid shift %s", async (days) => {
  const { ctx, submit } = setup();
  expect((await shiftTripDates(ctx, { ...write, days })).isError).toBe(true);
  expect(submit).not.toHaveBeenCalled();
});
it("rejects invalid booking dates before submitting any changes", async () => {
  const { ctx, submit, sections } = setup();
  sections[1]!.blocks.push({ type: "flight", id: 17, depart: { date: "2025-02-29" } });
  expect((await shiftTripDates(ctx, { ...write, days: 1 })).isError).toBe(true);
  expect(submit).not.toHaveBeenCalled();
});

it("keeps local flight dates across the international date line", async () => {
  const { ctx, entry, sections } = setup();
  sections[1]!.blocks.push({
    type: "flight",
    id: 17,
    depart: { date: "2026-01-01" },
    arrive: { date: "2025-12-31" },
  });
  const result = await shiftTripDates(ctx, { ...write, days: -1 });
  expect(result.isError).toBeUndefined();
  expect(entry.snapshot.itinerary.sections[1]!.blocks.at(-1)).toMatchObject({
    depart: { date: "2025-12-31" },
    arrive: { date: "2025-12-30" },
  });
});
it("refuses ambiguous dates for both tools", async () => {
  const { ctx, submit, sections } = setup();
  sections[3]!.date = sections[2]!.date;
  expect((await batchAddPlaces(ctx, { ...write, places })).isError).toBe(true);
  expect((await shiftTripDates(ctx, { ...write, days: 1 })).isError).toBe(true);
  expect(submit).not.toHaveBeenCalled();
});

it.each(["day", "note", "duplicate"])(
  "warns after a concurrent batch change to %s without resubmitting",
  async (change) => {
    const { ctx, submit } = setup((trip) => {
      const sections = trip.itinerary.sections;
      const day = sections[2]!;
      if (change === "day") [day.date, sections[3]!.date] = [sections[3]!.date, day.date];
      if (change === "note") Object.assign(day.blocks.at(-1)!, { text: { ops: [] } });
      if (change === "duplicate") sections[1]!.blocks.push(structuredClone(day.blocks.at(-1)!));
    });
    const result = await batchAddPlaces(ctx, {
      ...write,
      places: [{ day: "2026-06-01", place_id: "A", note: "keep" }],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/saved/i);
    expect(submit).toHaveBeenCalledOnce();
  },
);

it("rejects exhausted IDs before submitting", async () => {
  const { ctx, submit } = setup();
  const random = vi.spyOn(Math, "random").mockReturnValue(0.25);
  try {
    const result = await batchAddPlaces(ctx, { ...write, places });
    expect(result.isError).toBe(true);
    expect(submit).not.toHaveBeenCalled();
  } finally {
    random.mockRestore();
  }
});

it("avoids existing and newly allocated IDs", async () => {
  const { ctx, entry, sections } = setup();
  sections[1]!.blocks[0]!.id = 250000000;
  const random = vi
    .spyOn(Math, "random")
    .mockReturnValueOnce(0.25)
    .mockReturnValueOnce(0.5)
    .mockReturnValueOnce(0.5)
    .mockReturnValue(0.75);
  try {
    const result = await batchAddPlaces(ctx, {
      ...write,
      places: [{ place_id: "A" }, { place_id: "B" }],
    });
    expect(result.isError).toBeUndefined();
    expect(entry.snapshot.itinerary.sections[1]!.blocks.map((b) => b.id)).toEqual([
      250000000, 500000000, 750000000,
    ]);
  } finally {
    random.mockRestore();
  }
});

it.each(["new flight", "new endpoint", "deleted booking", "unrelated note"])(
  "checks the refreshed date set after %s",
  async (change) => {
    const { ctx, submit, sections } = setup((trip) => {
      const blocks = trip.itinerary.sections[1]!.blocks;
      if (change === "new flight")
        blocks.push({ id: 77, type: "flight", depart: { date: "2026-06-01" } });
      if (change === "new endpoint")
        Object.assign(blocks.at(-1)!, { arrive: { date: "2026-06-02" } });
      if (change === "deleted booking") blocks.pop();
      if (change === "unrelated note") blocks.unshift({ type: "note", id: 88 });
    });
    sections[1]!.blocks.push({ id: 78, type: "train", depart: { date: "2026-06-01" } });
    const result = await shiftTripDates(ctx, { ...write, days: 1 });
    if (change === "unrelated note") expect(result.isError).toBeUndefined();
    else {
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toMatch(/saved/i);
    }
    expect(submit).toHaveBeenCalledOnce();
  },
);

it.each(["train", "bus", "ferry", "flight"] as const)(
  "preserves valid local reversal on %s and refuses over 26 hours",
  async (type) => {
    const { ctx, submit, sections, entry } = setup();
    const arrive = { date: "2026-06-01", time: "07:59" };
    sections[1]!.blocks.push({
      type,
      id: 77,
      depart: { date: "2026-06-02", time: "10:00" },
      arrive,
    });
    expect((await shiftTripDates(ctx, { ...write, days: 1 })).isError).toBe(true);
    expect(submit).not.toHaveBeenCalled();
    arrive.time = "08:00";
    expect((await shiftTripDates(ctx, { ...write, days: 1 })).isError).toBeUndefined();
    expect(entry.snapshot.itinerary.sections[1]!.blocks.at(-1)).toMatchObject({
      depart: { date: "2026-06-03", time: "10:00" },
      arrive: { date: "2026-06-02", time: "08:00" },
    });
  },
);

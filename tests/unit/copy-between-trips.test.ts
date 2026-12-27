import { describe, expect, it, vi } from "vitest";
import { WanderlogError } from "../../src/errors.ts";
import { copyBetweenTrips } from "../../src/tools/copy-between-trips.ts";
import { bookingTrip, mockBookingContext, place } from "./helpers/booking-fixtures.ts";
import type { Section, Block } from "../../src/types.ts";

function day(date: string, ...blocks: Block[]): Section {
  return {
    type: "normal",
    heading: "",
    mode: "dayPlan",
    date,
    id: Number(date.slice(-2)) || 3,
    blocks,
  };
}
function setup() {
  const source = mockBookingContext(
    bookingTrip(
      day("2025-11-13", {
        id: 22,
        type: "place",
        place: place("Museum"),
        imageKeys: ["photo"],
        startTime: "2025-11-13T23:30:00+08:00",
        endTime: "2025-11-14T00:30:00+08:00",
        travelMode: "walking",
      }),
      day("2025-11-14", { id: 23, type: "note", text: { ops: [{ insert: "private text" }] } }),
      {
        ...day(""),
        date: null,
        heading: "Things",
        mode: "placeList",
        placeMarkerColor: "#123456",
        blocks: [{ id: 24, type: "checklist", items: [{ id: 25, checked: true }] }],
      },
    ),
  );
  const dest = mockBookingContext({
    ...bookingTrip(day("2025-11-14"), day("2025-11-15")),
    key: "destination",
    id: 7,
  });
  const { ctx } = dest;
  ctx.config = { cookieHeader: "" } as typeof ctx.config;
  ctx.tripCache.getEntry = async (key) =>
    key === source.entry.snapshot.key ? (source.entry as never) : (dest.entry as never);
  const args = {
    trip_key: "destination",
    source_trip_key: source.entry.snapshot.key,
    items: [
      { source_day: "day 1", target_day: "2025-11-14" },
      { source_day: "day 2", target_day: "2025-11-15" },
      { source_section: "Things", new_section: "Shopping" },
      { source_day: "day 1", target_day: "day 2", place_ref: "Museum" },
    ],
  };
  async function preview() {
    const result = await copyBetweenTrips(ctx, args);
    const text = result.content[0]!.text;
    expect(text).not.toContain("private text");
    expect(text).not.toContain(args.source_trip_key);
    expect(result.isError, text).toBeFalsy();
    expect(dest.submit).not.toHaveBeenCalled();
    const preview_token = /preview_token: (\w+)/.exec(text)![1];
    return { ...args, preview: false, preview_token };
  }
  return { ctx, args, source, dest, preview };
}
describe("copy between trips", () => {
  it("maps dates, preserves metadata and allocates independent IDs in one approved batch", async () => {
    const { ctx, source, dest, preview } = setup();
    const original = structuredClone(source.entry.snapshot);
    const result = await copyBetweenTrips(ctx, await preview());
    expect(result.isError, result.content[0]!.text).toBeFalsy();
    expect(source.entry.snapshot).toEqual(original);
    expect(source.submit).not.toHaveBeenCalled();
    expect(dest.submit).toHaveBeenCalledTimes(1);
    const [a, b, c] = dest.entry.snapshot.itinerary.sections;
    expect(a!.blocks[0]).toMatchObject({
      startTime: "2025-11-14T23:30:00+08:00",
      endTime: "2025-11-15T00:30:00+08:00",
      imageKeys: ["photo"],
      travelMode: "walking",
    });
    expect(b!.blocks.map((x) => x.type)).toEqual(["note", "place"]);
    expect(c).toMatchObject({
      heading: "Shopping",
      placeMarkerColor: "#123456",
      blocks: [{ items: [{ checked: true }] }],
    });
    const ids = [
      a!.blocks[0]!.id,
      ...b!.blocks.map((x) => x.id),
      c!.id,
      c!.blocks[0]!.id,
      Reflect.get(c!.blocks[0]!, "items")[0].id,
    ];
    expect(new Set([...ids, 22, 23, 24, 25, 13, 14, 15, 3]).size).toBe(14);
  });
  it.each(["source", "destination", "mapping", "alias", "token"])(
    "rejects changed %s",
    async (change) => {
      const { ctx, source, dest, preview } = setup();
      const args = await preview();
      if (change === "source") source.entry.version = source.client.version = 2;
      if (change === "destination") dest.entry.snapshot.title += "!";
      if (change === "mapping") args.items[0]!.target_day = "day 2";
      if (change === "alias") dest.entry.snapshot.id = source.entry.snapshot.id;
      if (change === "token") args.preview_token = undefined;
      expect((await copyBetweenTrips(ctx, args)).isError).toBe(true);
      expect(dest.submit).not.toHaveBeenCalled();
      expect(source.submit).not.toHaveBeenCalled();
    },
  );
  it.each(["unsupported", "credential", "unknown", "duplicate", "missing"])(
    "fails the full plan for %s",
    async (change) => {
      const { ctx, args, dest, source } = setup();
      const blocks = source.entry.snapshot.itinerary.sections[1]!.blocks;
      if (change === "unsupported") blocks.push({ id: 4, type: "flight" });
      if (change === "credential")
        blocks.push({
          id: 4,
          type: "note",
          text: { ops: [{ insert: "https://wanderlog.com/view/private" }] },
        });
      if (change === "unknown") Object.assign(args.items[0]!, { prevew: true });
      if (change === "duplicate") args.items.push(args.items[2]!);
      if (change === "missing") args.items[1]!.target_day = "day 5";
      expect((await copyBetweenTrips(ctx, args)).isError).toBe(true);
      expect(dest.submit).not.toHaveBeenCalled();
    },
  );
  it("cancels a rate-limited copy when the source changes during backoff", async () => {
    const { ctx, source, dest, preview } = setup();
    const args = await preview();
    vi.useFakeTimers();
    try {
      dest.submit.mockImplementationOnce(async () => {
        setTimeout(() => {
          source.entry.version = source.client.version = 2;
        }, 1000);
        throw new WanderlogError("Slow down", "rate_limited");
      });
      const result = copyBetweenTrips(ctx, args);
      await vi.advanceTimersByTimeAsync(2000);
      expect((await result).isError).toBe(true);
      expect(dest.submit).toHaveBeenCalledTimes(1);
      expect(dest.cache.applyLocalOp).not.toHaveBeenCalled();
      expect(source.submit).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("retains source day numbers in compound place references", async () => {
    const { ctx, args, source, dest, preview } = setup();
    source.entry.snapshot.itinerary.sections[1]!.blocks.push({
      type: "place",
      id: 26,
      place: place("Museum"),
    });
    const item = { source_day: "day 2", target_day: "day 1", place_ref: "Museum on day 1" };
    args.items = [item];
    expect((await copyBetweenTrips(ctx, args)).isError).toBe(true);
    expect(dest.submit).not.toHaveBeenCalled();
    item.place_ref = "Museum on day 2";
    expect((await copyBetweenTrips(ctx, await preview())).isError).toBeFalsy();
    expect(dest.submit).toHaveBeenCalledTimes(1);
  });
  it("does not disclose source contributors or votes when copying blocks or creating lists", async () => {
    const { ctx, source, dest, preview } = setup();
    const [day1, day2, list] = source.entry.snapshot.itinerary.sections;
    const membership = {
      addedBy: { type: "user", userId: 3478, username: "other-member" },
      upvotedBy: [{ userId: 4556 }],
    };
    for (const obj of [day1!.blocks[0]!, day2!.blocks[0]!, list!, list!.blocks[0]!])
      Object.assign(obj, structuredClone(membership));
    const before = structuredClone(source.entry.snapshot);
    expect((await copyBetweenTrips(ctx, await preview())).isError).toBeFalsy();
    expect(source.entry.snapshot).toEqual(before);
    const [first, second, newList] = dest.entry.snapshot.itinerary.sections;
    for (const obj of [first!.blocks[0]!, ...second!.blocks, newList!, newList!.blocks[0]!]) {
      expect(Reflect.get(obj, "addedBy")).toEqual({ type: "user", userId: ctx.userId });
      expect(Reflect.get(obj, "upvotedBy")).toEqual([]);
    }
    expect(JSON.stringify(dest.submit.mock.calls)).not.toContain("other-member");
  });
});

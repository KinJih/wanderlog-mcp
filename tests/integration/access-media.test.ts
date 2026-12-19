import { afterAll, beforeAll, describe, it, expect } from "vitest";
import { createContext, type AppContext } from "../../src/context.ts";
import { RestClient } from "../../src/transport/rest.ts";
import { addTransit } from "../../src/tools/add-transit.ts";
import { addNote } from "../../src/tools/add-note.ts";
import { addPlace } from "../../src/tools/add-place.ts";
import { getViewLink, listCollaborators } from "../../src/tools/collaboration.ts";
import { listTripMedia, updateTripMedia } from "../../src/tools/trip-media.ts";
import { isPlaceBlock, type ToolResult } from "../../src/types.ts";

describe("Sharing and photos on an isolated private itinerary", () => {
  let ctx: AppContext;
  let trip_key: string;
  const title = `WANDERDOG_TEST_${Date.now()}`;
  let created: { key: string; id: number } | undefined;
  async function verifyPrivateTestTrip(expected: { key: string; id: number }) {
    const saved = await ctx.rest.getTrip(expected.key);
    if (
      saved.key !== expected.key ||
      saved.id !== expected.id ||
      saved.userId !== ctx.userId ||
      saved.title !== title ||
      saved.privacy !== "private"
    )
      throw new Error("Refusing to modify an unverified test trip.");
  }
  beforeAll(async () => {
    ctx = createContext();
    ctx.userId = (await ctx.rest.getUser()).id;
    const geo = (await ctx.rest.geoAutocomplete("Lisbon"))[0]!;
    created = await ctx.rest.createTrip({
      geoIds: [geo.id],
      startDate: "2099-01-01",
      endDate: "2099-01-02",
      title,
      privacy: "private",
    });
    await verifyPrivateTestTrip(created);
    trip_key = created.key;
  }, 30000);
  afterAll(async () => {
    ctx?.pool.closeAll();
    if (created) {
      await verifyPrivateTestTrip(created);
      await ctx.rest.deleteTrip(created.key);
    }
  }, 20000);

  it("checks ownership and creates distinct, unsent view links without modifying the roster", async () => {
    const before = await ctx.rest.getTrip(trip_key);
    const roster = await listCollaborators(ctx, { trip_key });
    expect(roster.isError).toBeFalsy();
    expect(roster.content[0]!.text.includes("owner, you")).toBe(true);
    const note = "ExampleNoteOnly";
    const confirmation = "ExampleBookingOnly";
    expect((await addNote(ctx, { trip_key, day: "day 1", text: note })).isError).toBeFalsy();
    expect(
      (
        await addTransit(ctx, {
          trip_key,
          type: "train",
          carrier: "TestExampleTransport",
          from: "Lisbon",
          to: "Porto",
          depart_date: "2099-01-02",
          depart_time: "09:00",
          arrive_date: "2099-01-02",
          arrive_time: "11:00",
          confirmation_number: confirmation,
        })
      ).isError,
    ).toBeFalsy();
    const guest = new RestClient({ ...ctx.config, cookieHeader: "" });
    const keys = new Map<string, { show_notes: boolean; show_reservations: boolean }>();
    for (const show_notes of [false, true]) {
      for (const show_reservations of [false, true]) {
        const result = await getViewLink(ctx, { trip_key, show_notes, show_reservations });
        expect(result.isError).toBeFalsy();
        const url = result.content[0]!.text.split("\n")[0]!;
        expect(url.startsWith(ctx.config.baseUrl + "/view/")).toBe(true);
        const key = new URL(url).pathname.split("/").at(-1);
        if (!key || key === trip_key) throw new Error("Missing separate view key.");
        keys.set(key, { show_notes, show_reservations });
      }
    }
    expect(keys.size).toBe(4);
    // Check earlier links after the more permissive variants have been created.
    for (const [key, { show_notes, show_reservations }] of keys) {
      const visible = await guest.getGuideContent(key).catch(() => {
        throw new Error("Guest could not read the test view.");
      });
      const data = JSON.stringify(visible.itinerary.sections);
      expect(data.includes(note)).toBe(show_notes);
      expect(data.includes(confirmation)).toBe(show_reservations);
      expect(data.includes("TestExampleTransport")).toBe(show_reservations);
    }
    const after = await ctx.rest.getTrip(trip_key);
    expect(after.privacy).toBe("private");
    expect(after.editors?.map((x) => x.id).join() === before.editors?.map((x) => x.id).join()).toBe(
      true,
    );
    expect((await ctx.rest.listInvites(trip_key)).length).toBe(0);
  }, 90000);

  it("reorders, removes and replenishes place photos with REST readback", async () => {
    const added = await addPlace(ctx, { trip_key, place: "Castelo de São Jorge", day: "day 1" });
    expect(added.isError).toBeFalsy();
    const photos = async () =>
      (await ctx.rest.getTrip(trip_key)).itinerary.sections
        .flatMap((s) => s.blocks)
        .find(isPlaceBlock)!.imageKeys!;
    const current = async () => {
      const result = await listTripMedia(ctx, { trip_key });
      const ref = /media_ref (\w+)/.exec(result.content[0]!.text)?.[1];
      if (!ref) throw new Error("No current media reference.");
      return { trip_key, media_ref: ref, kind: "photo" as const };
    };
    const check = (r: ToolResult) => {
      if (r.isError) throw new Error(r.content[0]!.text);
    };
    const original = await photos();
    expect(original.length).toBeGreaterThan(1);
    const args = await current();
    check(await updateTripMedia(ctx, { ...args, action: "move", position: 1, new_position: 2 }));
    const moved = await photos();
    expect(moved[0] === original[1] && moved[1] === original[0]).toBe(true);
    expect(
      (await updateTripMedia(ctx, { ...args, action: "remove", position: 1, confirm: true }))
        .isError,
    ).toBe(true);
    check(
      await updateTripMedia(ctx, {
        ...(await current()),
        action: "remove",
        position: 1,
        confirm: true,
      }),
    );
    const removed = await photos();
    expect(removed.length).toBe(original.length - 1);
    expect(removed[0] === original[0]).toBe(true);
    check(await updateTripMedia(ctx, { ...(await current()), action: "refresh" }));
    const refreshed = await photos();
    expect(refreshed.length).toBeGreaterThan(removed.length);
    expect(removed.every((key, i) => refreshed[i] === key)).toBe(true);
  }, 80000);
});

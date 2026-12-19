import { it, expect, vi, describe } from "vitest";
import type { AppContext } from "../../src/context.ts";
import type { NoteBlock, PlaceBlock } from "../../src/types.ts";
import { listTripMedia, updateTripMedia } from "../../src/tools/trip-media.ts";
import { bookingTrip, mockBookingContext, place } from "./helpers/booking-fixtures.ts";
const trip_key = "example";
const imageKeys = ["a", "b", "c"];
const files = [
  { name: "Tickets.pdf", uri: "private", extra: { keep: true } },
  { fileName: "Map.pdf", key: "hidden" },
];
const note: NoteBlock = {
  id: 22,
  type: "note",
  text: { ops: [{ insert: "Bring tickets" }] },
  attachments: files,
};
const visit: PlaceBlock = { id: 21, type: "place", place: place("Castle"), imageKeys };
function setup(userId = 1) {
  const t = bookingTrip({ type: "normal", blocks: [visit, note] });
  Object.assign(t, { key: trip_key, userId: 1, editors: [{ id: 2, username: "editor" }] });
  const fake = mockBookingContext(t);
  fake.ctx.userId = userId;
  const getTrip = vi.fn(async () => structuredClone(fake.entry.snapshot));
  Object.assign(fake.ctx.rest, { getTrip });
  const blocks = () => fake.entry.snapshot.itinerary.sections[0]!.blocks;
  return { ...fake, getTrip, blocks };
}
async function ref(ctx: AppContext, index = 0) {
  const text = (await listTripMedia(ctx, { trip_key })).content[0]!.text;
  const media_ref = [...text.matchAll(/media_ref (\w+)/g)][index]![1]!;
  return { trip_key, media_ref };
}
describe("itinerary media", () => {
  it("isolates unsupported media and still allows edits to intact blocks", async () => {
    const { ctx, blocks } = setup();
    blocks().push(
      Object.assign({ ...visit, id: 99 }, { imageKeys: null }) as unknown as PlaceBlock,
    );
    expect((await listTripMedia(ctx, { trip_key })).content[0]!.text).toContain("Skipped 1");
    expect(
      (
        await updateTripMedia(ctx, {
          ...(await ref(ctx)),
          kind: "photo",
          action: "remove",
          confirm: true,
          position: 1,
        })
      ).isError,
    ).toBeFalsy();
    expect(blocks()[2]).toHaveProperty("imageKeys", null);
  });
  it("labels checklists and requires reselection after renaming", async () => {
    const { ctx, blocks, submit } = setup();
    blocks().push({ type: "checklist", id: 33, title: "Packing", items: [], attachments: files });
    const listing = (await listTripMedia(ctx, { trip_key })).content[0]!.text;
    expect(listing).toContain('Checklist "Packing"');
    expect(listing).toContain("block 3");
    const selected = await ref(ctx, 2);
    Object.assign(blocks()[2]!, { title: "Insurance" });
    expect(
      (
        await updateTripMedia(ctx, {
          ...selected,
          kind: "attachment",
          action: "remove",
          confirm: true,
          position: 1,
        })
      ).isError,
    ).toBe(true);
    expect(submit).not.toHaveBeenCalled();
  });
  it.each(["place", "day"])(
    "reports a changed %s after a successful media write",
    async (change) => {
      const { ctx, refreshAfterSubmit } = setup();
      refreshAfterSubmit((saved) => {
        const section = saved.itinerary.sections[0]!;
        if (change === "place") Object.assign(section.blocks[0]!, { place: place("Museum") });
        else section.date = "2099-01-03";
      });
      expect(
        (
          await updateTripMedia(ctx, {
            ...(await ref(ctx)),
            kind: "photo",
            action: "remove",
            position: 1,
            confirm: true,
          })
        ).isError,
      ).toBe(true);
    },
  );
  it("verifies removal of the last attachment when the note disappears from the list", async () => {
    const { ctx, blocks } = setup();
    Object.assign(blocks()[1]!, { attachments: [files[0]] });
    expect(
      (
        await updateTripMedia(ctx, {
          ...(await ref(ctx, 1)),
          kind: "attachment",
          action: "remove",
          position: 1,
          confirm: true,
        })
      ).isError,
    ).toBeFalsy();
    expect(blocks()[1]).toHaveProperty("attachments", []);
  });
  it("lists names without attachment URLs, raw IDs or object keys", async () => {
    const { ctx } = setup();
    const text = (await listTripMedia(ctx, { trip_key })).content[0]!.text;
    expect(text).toContain("photos 3");
    expect(text).toContain("Tickets.pdf");
    expect(text).not.toMatch(/private|hidden|uri|imageKeys/);
  });
  it("paginates by block", async () => {
    const { ctx, blocks } = setup();
    for (let i = 0; i < 10; i++) blocks().push({ ...visit, id: 50 + i });
    expect(
      (await listTripMedia(ctx, { trip_key, page: 2 })).content[0]!.text.match(/media_ref /g),
    ).toHaveLength(2);
    expect((await listTripMedia(ctx, { trip_key, page: 3 })).isError).toBe(true);
  });
  it("rejects a non-editor even with a valid reference", async () => {
    const { ctx, submit } = setup();
    const args = await ref(ctx);
    ctx.userId = 9;
    expect((await listTripMedia(ctx, { trip_key })).isError).toBe(true);
    expect(
      (
        await updateTripMedia(ctx, {
          ...args,
          action: "remove",
          kind: "photo",
          position: 1,
          confirm: true,
        })
      ).isError,
    ).toBe(true);
    expect(submit).not.toHaveBeenCalled();
  });
  it("tolerates serialization differences in attachment properties", async () => {
    const { ctx, getTrip, entry } = setup();
    const rest = structuredClone(entry.snapshot);
    (rest.itinerary.sections[0]!.blocks[1] as NoteBlock).attachments = [
      { extra: { keep: true }, uri: "private", name: "Tickets.pdf" },
      files[1],
    ];
    getTrip.mockResolvedValue(rest);
    expect(
      (
        await updateTripMedia(ctx, {
          ...(await ref(ctx, 1)),
          kind: "attachment",
          action: "move",
          position: 2,
          new_position: 1,
        })
      ).isError,
    ).toBeFalsy();
  });
  it("reorders attachments as intact records and refuses stale removal", async () => {
    const { ctx, submit, blocks } = setup(2);
    const args = { ...(await ref(ctx, 1)), kind: "attachment" as const };
    expect(
      (await updateTripMedia(ctx, { ...args, action: "move", position: 1, new_position: 2 }))
        .isError,
    ).toBeFalsy();
    expect((blocks()[1] as NoteBlock).attachments).toEqual([files[1], files[0]]);
    expect(
      (await updateTripMedia(ctx, { ...args, action: "remove", position: 1, confirm: true }))
        .isError,
    ).toBe(true);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(
      (
        await updateTripMedia(ctx, {
          ...(await ref(ctx, 1)),
          kind: "attachment",
          action: "remove",
          position: 1,
          confirm: true,
        })
      ).isError,
    ).toBeFalsy();
    expect(blocks()[1]).toEqual({ ...note, attachments: [files[0]] });
    expect(blocks()[0]).toEqual(visit);
  });
  it.each([
    { action: "remove", position: 1 },
    { action: "remove", confirm: true, position: 3 },
    { action: "move", position: 1 },
    { action: "move", position: 1, new_position: 3 },
    { action: "refresh" },
  ] as const)("rejects invalid attachment operations %j", async (change) => {
    const { ctx, submit } = setup();
    expect(
      (await updateTripMedia(ctx, { ...(await ref(ctx, 1)), kind: "attachment", ...change }))
        .isError,
    ).toBe(true);
    expect(submit).not.toHaveBeenCalled();
  });
  it("appends missing photos in order, skipping duplicates", async () => {
    const { ctx, rest, submit, blocks } = setup();
    rest.getPlacePhotos.mockResolvedValue(["b", "d", "d", "e"]);
    const refresh = async () =>
      updateTripMedia(ctx, { ...(await ref(ctx)), kind: "photo", action: "refresh" });
    expect((await refresh()).isError).toBeFalsy();
    expect((blocks()[0] as PlaceBlock).imageKeys).toEqual([...imageKeys, "d", "e"]);
    expect((await refresh()).isError).toBeFalsy();
    expect(submit).toHaveBeenCalledTimes(1);
  });
  it("can attach the first place photos", async () => {
    const { ctx, blocks } = setup();
    delete (blocks()[0] as PlaceBlock).imageKeys;
    expect(
      (await updateTripMedia(ctx, { ...(await ref(ctx)), kind: "photo", action: "refresh" }))
        .isError,
    ).toBeFalsy();
    expect((blocks()[0] as PlaceBlock).imageKeys).toEqual(["test-photo"]);
  });
  it("checks the current selection again after a photo lookup", async () => {
    const { ctx, rest, blocks, submit } = setup();
    rest.getPlacePhotos.mockImplementationOnce(async () => {
      (blocks()[0] as PlaceBlock).imageKeys = ["a", "c", "b"];
      return ["d"];
    });
    expect(
      (await updateTripMedia(ctx, { ...(await ref(ctx)), kind: "photo", action: "refresh" }))
        .isError,
    ).toBe(true);
    expect(submit).not.toHaveBeenCalled();
  });
  it("reports unverifiable concurrent edits without repeating a deletion", async () => {
    const { ctx, submit, refreshAfterSubmit } = setup();
    refreshAfterSubmit((t) => {
      (t.itinerary.sections[0]!.blocks[0] as PlaceBlock).imageKeys = ["other"];
    });
    expect(
      (
        await updateTripMedia(ctx, {
          ...(await ref(ctx)),
          kind: "photo",
          action: "remove",
          position: 2,
          confirm: true,
        })
      ).isError,
    ).toBe(true);
    expect(submit).toHaveBeenCalledTimes(1);
  });
});

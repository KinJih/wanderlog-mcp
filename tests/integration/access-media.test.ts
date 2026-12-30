import { isDeepStrictEqual } from "node:util";
import { expect, it } from "vitest";
import { createContext, type AppContext } from "../../src/context.ts";
import { RestClient } from "../../src/transport/rest.ts";
import { addTransit } from "../../src/tools/add-transit.ts";
import { addNote } from "../../src/tools/add-note.ts";
import { addPlace } from "../../src/tools/add-place.ts";
import { getViewLink, listCollaborators } from "../../src/tools/collaboration.ts";
import { listTripMedia, updateTripMedia } from "../../src/tools/trip-media.ts";
import { isPlaceBlock, type ToolResult, type TripPlan } from "../../src/types.ts";
import { withPrivateTrip } from "./helpers/disposable.ts";

type Scenario = {
  ctx: AppContext;
  trip_key: string;
  read: () => Promise<TripPlan>;
  fixturePlaceId: string;
  setStage: (label: string) => void;
};

async function testPrivateTrip(feature: string, run: (scenario: Scenario) => Promise<void>) {
  let ctx: AppContext | undefined;
  let stage = "designated fixture identity";
  try {
    ctx = createContext();
    const fixtureKey = process.env.WANDERLOG_TRIP_KEY;
    if (!fixtureKey) throw new Error("Missing designated fixture.");
    const [user, trips, { tripPlan, geos }] = await Promise.all([
      ctx.rest.getUser(),
      ctx.rest.listTrips(),
      ctx.rest.getTripWithResources(fixtureKey),
    ]);
    const matches = trips.filter((trip) => trip.title === "MCP Development Test");
    const anchor = tripPlan.itinerary.sections
      .flatMap((section) => section.blocks)
      .find(
        (block) =>
          block && isPlaceBlock(block) && block.place.name === "Taipei 101 Shopping center",
      );
    if (
      matches.length !== 1 ||
      matches[0]?.key !== fixtureKey ||
      matches[0].id !== tripPlan.id ||
      tripPlan.key !== fixtureKey ||
      tripPlan.title !== "MCP Development Test" ||
      tripPlan.userId !== user.id ||
      tripPlan.privacy !== "private" ||
      tripPlan.startDate !== "2027-04-12" ||
      tripPlan.endDate !== "2027-04-14" ||
      !geos.some((geo) => /^taipei(?: city)?$/i.test(geo.name)) ||
      !anchor ||
      !isPlaceBlock(anchor) ||
      !anchor.place.place_id
    ) {
      throw new Error("Incorrect designated fixture.");
    }
    ctx.userId = user.id;
    const fixturePlaceId = anchor.place.place_id;
    const authenticated = ctx;
    stage = "private disposable trip setup";
    await withPrivateTrip(authenticated, feature, async (trip_key, read) => {
      await run({
        ctx: authenticated,
        trip_key,
        read,
        fixturePlaceId,
        setStage: (label) => {
          stage = label;
        },
      });
      stage = "private disposable trip cleanup";
    });
  } catch {
    // Raw API errors can contain trip or share keys in endpoint paths.
    throw new Error(`Private trip verification failed during ${stage}.`);
  } finally {
    ctx?.pool.closeAll();
  }
}

function toolText(result: ToolResult) {
  if (result.isError || !result.content[0]?.text) throw new Error("Tool did not succeed.");
  return result.content[0].text;
}

it("checks private and view-only access in an isolated trip without sharing links", async () => {
  await testPrivateTrip("SHARING", async ({ ctx, trip_key, read, setStage }) => {
    const before = await read();
    setStage("owner and initial invitation roster");
    const roster = toolText(await listCollaborators(ctx, { trip_key }));
    expect(/owner(?:, you| \(you\))/i.test(roster)).toBe(true);
    expect((await ctx.rest.listInvites(trip_key)).length).toBe(0);

    const guest = new RestClient({ ...ctx.config, cookieHeader: "" });

    setStage("note seed and readback");
    const note = "ExampleNoteOnly";
    toolText(await addNote(ctx, { trip_key, day: "day 1", text: note }));
    expect(JSON.stringify((await read()).itinerary.sections).includes(note)).toBe(true);

    setStage("reservation seed and readback");
    const confirmation = "ExampleBookingOnly";
    const carrier = "TestExampleTransport";
    toolText(
      await addTransit(ctx, {
        trip_key,
        type: "train",
        carrier,
        from: "Taipei",
        to: "Kaohsiung",
        depart_date: "2095-12-02",
        depart_time: "09:00",
        arrive_date: "2095-12-02",
        arrive_time: "11:00",
        confirmation_number: confirmation,
      }),
    );
    const seeded = await read();
    const saved = JSON.stringify(seeded.itinerary.sections);
    expect(saved.includes(confirmation) && saved.includes(carrier)).toBe(true);

    setStage("view-only link creation");
    const keys = new Map<string, { show_notes: boolean; show_reservations: boolean }>();
    for (const show_notes of [false, true]) {
      for (const show_reservations of [false, true]) {
        const result = toolText(
          await getViewLink(ctx, { trip_key, show_notes, show_reservations }),
        );
        const url = new URL(result.split("\n")[0]!);
        const key = /^\/view\/([^/]+)$/.exec(url.pathname)?.[1];
        expect(
          url.origin === new URL(ctx.config.baseUrl).origin &&
            !!key &&
            !url.search &&
            !url.hash &&
            !url.username &&
            !url.password &&
            key !== trip_key &&
            key !== seeded.editKey &&
            key !== seeded.suggestKey,
        ).toBe(true);
        keys.set(key!, { show_notes, show_reservations });
        expect(isDeepStrictEqual((await read()).itinerary, seeded.itinerary)).toBe(true);
      }
    }
    expect(keys.size).toBe(4);

    setStage("anonymous readback of all view-only links");
    // Check earlier links after creating the more permissive variants.
    for (const [key, { show_notes, show_reservations }] of keys) {
      const visible = await guest.getGuideContent(key);
      expect(visible.id === seeded.id && visible.title === seeded.title).toBe(true);
      expect(!visible.editKey && !visible.suggestKey).toBe(true);
      const data = JSON.stringify(visible.itinerary.sections);
      expect(data.includes(note)).toBe(show_notes);
      expect(data.includes(confirmation)).toBe(show_reservations);
      expect(data.includes(carrier)).toBe(show_reservations);
    }

    setStage("unchanged privacy, editor roster and invitations");
    const after = await read();
    expect(after.privacy === "private").toBe(true);
    expect(
      isDeepStrictEqual(
        after.editors?.map(({ id }) => id),
        before.editors?.map(({ id }) => id),
      ),
    ).toBe(true);
    expect((await ctx.rest.listInvites(trip_key)).length).toBe(0);
  });
}, 150_000);

it("reorders, removes and replenishes place photos with REST and WebSocket readback", async () => {
  await testPrivateTrip("MEDIA", async ({ ctx, trip_key, read, fixturePlaceId, setStage }) => {
    setStage("place seed and photo readback");
    toolText(await addPlace(ctx, { trip_key, place_id: fixturePlaceId, day: "day 1" }));
    const photos = async () => {
      const block = (await read()).itinerary.sections
        .flatMap((section) => section.blocks)
        .find((item) => item && isPlaceBlock(item) && item.place.place_id === fixturePlaceId);
      if (!block || !isPlaceBlock(block) || !block.imageKeys) {
        throw new Error("Missing seeded place or photos.");
      }
      return block.imageKeys;
    };
    const current = async () => {
      const text = toolText(await listTripMedia(ctx, { trip_key }));
      const ref = /media_ref (\w+)/.exec(text)?.[1];
      if (!ref) throw new Error("No current media reference.");
      return { trip_key, media_ref: ref, kind: "photo" as const };
    };

    const original = await photos();
    expect(original.length).toBeGreaterThan(1);
    const args = await current();

    setStage("photo reorder and readback");
    toolText(await updateTripMedia(ctx, { ...args, action: "move", position: 1, new_position: 2 }));
    const moved = await photos();
    expect(isDeepStrictEqual(moved, [original[1], original[0], ...original.slice(2)])).toBe(true);

    setStage("stale photo reference rejection");
    expect(
      !!(await updateTripMedia(ctx, { ...args, action: "remove", position: 1, confirm: true }))
        .isError,
    ).toBe(true);
    expect(isDeepStrictEqual(await photos(), moved)).toBe(true);

    setStage("photo removal and readback");
    toolText(
      await updateTripMedia(ctx, {
        ...(await current()),
        action: "remove",
        position: 1,
        confirm: true,
      }),
    );
    const removed = await photos();
    expect(isDeepStrictEqual(removed, moved.slice(1))).toBe(true);

    setStage("photo replenishment and readback");
    toolText(await updateTripMedia(ctx, { ...(await current()), action: "refresh" }));
    const refreshed = await photos();
    expect(refreshed.length).toBeGreaterThan(removed.length);
    expect(isDeepStrictEqual(refreshed.slice(0, removed.length), removed)).toBe(true);
    expect(refreshed.includes(moved[0]!)).toBe(true);
  });
}, 120_000);

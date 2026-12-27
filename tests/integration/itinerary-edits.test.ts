import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createContext, type AppContext } from "../../src/context.ts";
import { addChecklist } from "../../src/tools/add-checklist.ts";
import { setChecklistItem } from "../../src/tools/set-checklist-item.ts";
import { editChecklistItem } from "../../src/tools/checklist-items.ts";
import { addNote } from "../../src/tools/add-note.ts";
import { moveBlock } from "../../src/tools/move-block.ts";
import { addPlace } from "../../src/tools/add-place.ts";
import { annotatePlace } from "../../src/tools/annotate-place.ts";
import { addFlight, editFlight } from "../../src/tools/flights.ts";
import { createTrip } from "../../src/tools/create-trip.ts";
import { isChecklistBlock, isPlaceBlock, type FlightBlock } from "../../src/types.ts";
import { deltaPlainText } from "../../src/rich-text.ts";

describe("Itinerary edits (private disposable trip)", () => {
  let ctx: AppContext;
  let trip_key: string;
  const day = "day 1";
  const sections = async () => (await ctx.rest.getTrip(trip_key)).itinerary.sections;
  beforeAll(async () => {
    ctx = createContext();
    ctx.userId = (await ctx.rest.getUser()).id;
    const trip = await createTrip(ctx, {
      destination: "Lisbon",
      start_date: "2099-01-01",
      end_date: "2099-01-03",
      title: `WANDERDOG_TEST_${Date.now()}`,
      privacy: "private",
    });
    const key = /Key: (\w+)/.exec(trip.content[0]!.text)?.[1];
    if (!key || trip.isError) throw new Error("Could not create a disposable trip.");
    trip_key = key;
  }, 30000);
  afterAll(async () => {
    ctx?.pool.closeAll();
    if (trip_key) await ctx.rest.deleteTrip(trip_key);
  }, 20000);
  it("recalculates the visit end using the existing start", async () => {
    const place = "Castelo de São Jorge";
    expect(
      (await addPlace(ctx, { trip_key, place, day, start_time: "10:15", end_time: "11:00" }))
        .isError,
    ).toBeFalsy();
    expect(
      (await annotatePlace(ctx, { trip_key, place: "Castelo", duration_minutes: 95 })).isError,
    ).toBeFalsy();
    expect((await sections()).flatMap((s) => s.blocks).find(isPlaceBlock)).toMatchObject({
      startTime: "10:15",
      endTime: "11:50",
    });
  }, 40000);
  it("moves a rich note across days intact", async () => {
    expect((await addNote(ctx, { trip_key, day, text: "Bring **tickets**" })).isError).toBeFalsy();
    const before = (await sections())
      .find((s) => s.date === "2099-01-01")!
      .blocks.find((b) => b.type === "note")!;
    expect(before).toBeDefined();
    expect(
      (
        await moveBlock(ctx, {
          trip_key,
          block: "note: Bring",
          source_day: day,
          target_day: "day 2",
          position: 1,
        })
      ).isError,
    ).toBeFalsy();
    const after = await sections();
    expect(after.find((s) => s.date === "2099-01-02")!.blocks[0]).toEqual(before);
    expect(after.flatMap((s) => s.blocks).filter((b) => b.id === before.id)).toHaveLength(1);
  }, 30000);
  it("edits a checked item without resetting its ID or state", async () => {
    const args = { trip_key, day, checklist: "Packing", item: "Camera" };
    const read = async () =>
      (await sections()).flatMap((s) => s.blocks).find(isChecklistBlock)!.items[0]!;
    expect(
      (await addChecklist(ctx, { trip_key, day, title: args.checklist, items: [args.item] }))
        .isError,
    ).toBeFalsy();
    expect((await setChecklistItem(ctx, { ...args, checked: true })).isError).toBeFalsy();
    const before = await read();
    expect(before.checked).toBe(true);
    expect(
      (await editChecklistItem(ctx, { ...args, new_text: "Camera and battery" })).isError,
    ).toBeFalsy();
    const saved = await read();
    expect(saved).toMatchObject({ id: before.id, checked: true });
    expect(deltaPlainText(saved.text).trim()).toBe("Camera and battery");
  }, 30000);
  it("persists flight details, airport pins and notes on the original leg", async () => {
    const flight = "XY123";
    const read = async () =>
      (await sections()).flatMap((s) => s.blocks).find((b) => b.type === "flight") as FlightBlock;
    expect(
      (
        await addFlight(ctx, {
          trip_key,
          flight,
          airline_name: "Example",
          from_airport: "LIS",
          to_airport: "MAD",
          depart_date: "2099-01-02",
          arrive_date: "2099-01-02",
          depart_time: "10:00",
          arrive_time: "12:00",
          notes: "Before",
        })
      ).isError,
    ).toBeFalsy();
    const before = await read();
    expect(
      (
        await editFlight(ctx, {
          trip_key,
          flight,
          new_flight: "ZZ456",
          airline_name: "Sample Air",
          airline_icao: "SMP",
          to_airport: "OPO",
          to_airport_search: "Porto Airport",
          confirmation_number: "TEST",
          traveler_names: ["Example"],
          notes: "Bring tickets",
          arrive_time: "11:30",
        })
      ).isError,
    ).toBeFalsy();
    const saved = await read();
    expect(saved).toMatchObject({
      id: before.id,
      depart: before.depart,
      arrive: { time: "11:30", airport: { iata: "OPO" } },
      flightInfo: { number: 456, airline: { iata: "ZZ", icao: "SMP", name: "Sample Air" } },
      confirmationNumber: "TEST",
      travelerNames: ["Example"],
    });
    expect(saved.arrive?.airport?.googlePlace?.place_id).toBeTruthy();
    expect(saved.arrive?.airport?.googlePlace?.place_id).not.toEqual(
      before.arrive?.airport?.googlePlace?.place_id,
    );
    expect(deltaPlainText(saved.text).trim()).toBe("Bring tickets");
  }, 60000);
});

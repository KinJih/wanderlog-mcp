import { expect, it } from "vitest";
import { setSectionStyle } from "../../src/tools/set-section-style.ts";
import { budgetTrip } from "../fixtures/budget-trip.ts";
import { mockBookingContext } from "./helpers/booking-fixtures.ts";
const trip_key = budgetTrip.key;
const args = { trip_key, section: "Places to visit", color: "#ABCDEF", icon: "bed" as const };
it("changes only the requested marker fields and skips a repeat", async () => {
  const { ctx, entry, submit } = mockBookingContext(budgetTrip);
  const section = entry.snapshot.itinerary.sections[0]!;
  section.placeMarkerIcon = "car";
  for (let i = 0; i < 2; i++)
    expect(await setSectionStyle(ctx, args)).not.toHaveProperty("isError");
  expect(entry.snapshot.itinerary.sections[0]).toEqual({
    ...section,
    placeMarkerColor: "#abcdef",
    placeMarkerIcon: "bed",
  });
  expect(submit).toHaveBeenCalledTimes(1);
});
it("targets a day by date and preserves the existing color", async () => {
  const { ctx, entry } = mockBookingContext(budgetTrip);
  Object.assign(entry.snapshot.itinerary.sections[0]!, {
    mode: "dayPlan",
    date: "2026-06-01",
    placeMarkerColor: "#112233",
  });
  await setSectionStyle(ctx, { trip_key, day: "2026-06-01", icon: "subway" });
  expect(entry.snapshot.itinerary.sections[0]).toMatchObject({
    placeMarkerColor: "#112233",
    placeMarkerIcon: "subway",
  });
});
it("rejects duplicate headings, invalid colors, missing changes and conflicting selectors", async () => {
  const { ctx, entry, submit } = mockBookingContext(budgetTrip);
  for (const input of [
    { ...args, color: "red" },
    { ...args, day: "day 1" },
    { trip_key, section: args.section },
  ])
    expect(await setSectionStyle(ctx, input)).toMatchObject({ isError: true });
  entry.snapshot.itinerary.sections.push({ ...entry.snapshot.itinerary.sections[0]!, id: 2 });
  expect(await setSectionStyle(ctx, args)).toMatchObject({ isError: true });
  expect(submit).not.toHaveBeenCalled();
});

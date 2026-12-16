import { expect, it } from "vitest";
import { formatSections } from "../../src/tools/list-sections.ts";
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

it("uses the displayed name of a blank default list and refuses a name collision", async () => {
  const { ctx, entry, submit } = mockBookingContext(budgetTrip);
  entry.snapshot.itinerary.sections[0]!.heading = "";
  expect(await setSectionStyle(ctx, args)).not.toHaveProperty("isError");
  const sections = entry.snapshot.itinerary.sections;
  expect(sections[0]!.placeMarkerColor).toBe("#abcdef");
  sections.push({ ...sections[0]!, id: 999, heading: "Places to visit" });
  expect(await setSectionStyle(ctx, { ...args, color: "#123456" })).toMatchObject({
    isError: true,
  });
  expect(submit).toHaveBeenCalledTimes(1);
});

function days(firstDate: string | null) {
  const mock = mockBookingContext(budgetTrip);
  const trip = mock.entry.snapshot;
  trip.itinerary.sections = [firstDate, "2026-06-01"].map((date, index) => ({
    id: index + 1,
    mode: "dayPlan",
    type: "normal",
    heading: "",
    date,
    blocks: [],
  }));
  return mock;
}
it("counts undated days exactly as list_sections does", async () => {
  const { ctx, entry } = days(null);
  expect(formatSections(entry.snapshot)).toContain("Day 1 (undated)");
  expect(formatSections(entry.snapshot)).toContain("Day 2 (2026-06-01)");
  await setSectionStyle(ctx, { trip_key, day: "day 1", icon: "bed" });
  await setSectionStyle(ctx, { trip_key, day: "2", icon: "car" });
  expect(entry.snapshot.itinerary.sections.map((s) => s.placeMarkerIcon)).toEqual(["bed", "car"]);
});
it("requires a day number for repeated dates", async () => {
  const { ctx, entry, submit } = days("2026-06-01");
  for (const day of ["2026-06-01", "June 1"]) {
    const result = await setSectionStyle(ctx, { trip_key, day, icon: "bed" });
    expect(result).toMatchObject({ isError: true });
    expect(result.content[0]!.text).toMatch(/day number/i);
  }
  expect(submit).not.toHaveBeenCalled();
  await setSectionStyle(ctx, { trip_key, day: "day 2", icon: "bed" });
  expect(entry.snapshot.itinerary.sections.map((s) => s.placeMarkerIcon)).toEqual([
    undefined,
    "bed",
  ]);
});

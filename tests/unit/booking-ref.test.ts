import { expect, it } from "vitest";
import { formatTrip } from "../../src/formatters/trip-summary.ts";
import { resolveBookingRef } from "../../src/resolvers/booking-ref.ts";
import { getTrip } from "../../src/tools/get-trip.ts";
import type { PlaceBlock, TransitBlock } from "../../src/types.ts";
import { bookingTrip, mockBookingContext, place } from "./helpers/booking-fixtures.ts";

function hotel(id: number, name: string, checkIn: string | null): PlaceBlock {
  return {
    id,
    type: "place",
    place: place(name),
    hotel: { checkIn, checkOut: null, travelerNames: [], confirmationNumber: null },
  };
}

function leg(id: number, from: string, to: string, date?: string): TransitBlock {
  return {
    id,
    type: "train",
    carrier: "Example Rail",
    depart: { place: place(from), date },
    arrive: { place: place(to) },
  };
}

const trip = bookingTrip(
  {
    type: "hotels",
    blocks: [hotel(80, "Pine Inn", "2026-12-14"), hotel(81, "River Lodge", "2026-12-13")],
  },
  {
    type: "transit",
    blocks: [
      leg(91, "Hill Station", "Bay", "2026-12-14"),
      leg(90, "Bay", "Lake"),
      leg(92, "Harbor Pier", "Oak Station", "2026-12-13"),
    ],
  },
  {
    type: "normal",
    blocks: [
      { id: 82, type: "place", place: place("River Lodge") },
      leg(93, "Oak Station", "Hill Station", "2026-12-14"),
    ],
  },
);

it.each([
  ["hotel", "  RIVER \t LODGE ", 81],
  ["hotel", "2", 81],
  ["hotel", " \t#1 ", 80],
  ["hotel", " ID:81 ", 81],
  ["transit", "  harbor  PIER ", 92],
  ["transit", "  HARBOR  PIER\t ->  oak  station ", 92],
  ["transit", "Oak Station→Hill Station", 93],
  ["transit", "Lake", 90],
  ["transit", "#3", 92],
  ["transit", "4", 93],
  ["transit", "id:91", 91],
] as const)("selects a %s by %j", (kind, ref, id) => {
  expect(resolveBookingRef(trip, ref, kind).block.id).toBe(id);
});

it("lists all transit bookings with their original indices and IDs when a reference is ambiguous", () => {
  expect(() => resolveBookingRef(trip, "Bay", "transit")).toThrow(
    expect.objectContaining({
      code: "booking_ambiguous",
      message: expect.stringMatching(
        /Use #<index> or id:<id>\.\nExisting transit bookings\n {2}1\. train .*"Hill Station" -> "Bay" .*\[id:91\]\n {2}2\. train .*"Bay" -> "Lake" .*\[id:90\]\n {2}3\. .*\[id:92\]\n {2}4\. .*\[id:93\]$/,
      ),
    }),
  );
});

it("distinguishes ambiguous routes whose station names contain arrows", () => {
  const transit = bookingTrip({
    type: "transit",
    blocks: [leg(91, "A -> B", "C"), leg(92, "A", "B -> C")],
  });
  expect(() => resolveBookingRef(transit, "A -> B -> C", "transit")).toThrow(
    /"A -> B" -> "C" .*\[id:91\]\n.*"A" -> "B -> C" .*\[id:92\]/,
  );
});

it("lists only safe integer IDs and selects only the numeric ID from matching spellings", () => {
  const stringId = hotel(123, "String ID Inn", "2026-12-14");
  Reflect.set(stringId, "id", "123");
  const numericId = hotel(123, "Numeric ID Inn", "2026-12-14");
  const unsafeId = hotel(Number.MAX_SAFE_INTEGER + 1, "Unsafe ID Inn", "2026-12-14");
  const hotels = bookingTrip({ type: "hotels", blocks: [stringId, numericId, unsafeId] });

  expect(resolveBookingRef(hotels, "id:123", "hotel").block).toBe(numericId);
  expect(() => resolveBookingRef(hotels, `id:${unsafeId.id}`, "hotel")).toThrow(
    /\n {2}1\. hotel String ID Inn .*\[no usable id\]\n {2}2\. hotel Numeric ID Inn .*\[id:123\]\n {2}3\. hotel Unsafe ID Inn .*\[no usable id\]$/,
  );
});

it("marks booking IDs shared with non-booking blocks as duplicates", () => {
  const hotels = bookingTrip(
    { type: "hotels", blocks: [hotel(80, "Pine Inn", "2026-12-14")] },
    { type: "normal", blocks: [{ id: 80, type: "place", place: place("Museum") }] },
  );

  expect(() => resolveBookingRef(hotels, "Missing hotel", "hotel")).toThrow(
    /\n {2}1\. hotel Pine Inn .*\[duplicate id\]$/,
  );
});

it.each(["the train", "Hill", "Oak -> Hill Station", "5", "id:80", " \t "])(
  "lists the transit legs in document order when %j cannot select one",
  (ref) => {
    expect(() => resolveBookingRef(trip, ref, "transit")).toThrow(
      expect.objectContaining({
        code: "booking_not_found",
        message: expect.stringMatching(
          /\n {2}1\. .*\[id:91\]\n {2}2\. .*\[id:90\]\n {2}3\. .*\[id:92\]\n {2}4\. .*\[id:93\]$/,
        ),
      }),
    );
  },
);

it.each(["hotel", "transit"] as const)(
  "checks index and exact name for a numeric %s reference",
  (kind) => {
    const numericTrip = bookingTrip({
      type: kind === "hotel" ? "hotels" : "transit",
      blocks:
        kind === "hotel"
          ? [hotel(81, "2", "2026-12-14"), hotel(82, "River Lodge", "2026-12-13")]
          : [leg(81, "2", "9"), leg(82, "Bay", "Lake")],
    });
    expect(() => resolveBookingRef(numericTrip, " 2 ", kind)).toThrow(
      expect.objectContaining({
        code: "booking_ambiguous",
        message: expect.stringMatching(/\n {2}1\. .*\[id:81\]\n {2}2\. .*\[id:82\]$/),
      }),
    );
    expect(resolveBookingRef(numericTrip, "#2", kind).block.id).toBe(82);
  },
);

it("accepts a numeric name alone or when it matches the same booking as the index", () => {
  const numericTrip = bookingTrip({ type: "transit", blocks: [leg(81, "1", "9")] });
  expect(resolveBookingRef(numericTrip, "1", "transit").block.id).toBe(81);
  expect(resolveBookingRef(numericTrip, "9", "transit").block.id).toBe(81);
});

it("preserves compatibility characters in names and selector syntax", () => {
  const numericTrip = bookingTrip({
    type: "hotels",
    blocks: [hotel(81, "Pine Inn", "2026-12-14"), hotel(82, "①", "2026-12-13")],
  });
  expect(resolveBookingRef(numericTrip, " ① ", "hotel").block.id).toBe(82);
  expect(resolveBookingRef(numericTrip, "1", "hotel").block.id).toBe(81);
  for (const ref of ["＃1", "ｉｄ:81"]) {
    expect(() => resolveBookingRef(numericTrip, ref, "hotel")).toThrow(
      expect.objectContaining({ code: "booking_not_found" }),
    );
  }
});

it("numbers only hotels displayed by get_trip and keeps hidden hotels selectable by ID", () => {
  const unnamed = hotel(80, "", "2026-12-14");
  const missingName = hotel(81, "Missing", "2026-12-15");
  Reflect.deleteProperty(missingName.place, "name");
  const missingPlace = hotel(82, "Missing", "2026-12-16");
  Reflect.deleteProperty(missingPlace, "place");
  const visible = hotel(83, "Pine Inn", "2026-12-17");
  const hotels = bookingTrip({
    type: "hotels",
    blocks: [unnamed, missingName, missingPlace, visible],
  });

  for (const format of ["concise", "detailed"] as const) {
    expect(formatTrip(hotels, format)).toMatch(/🏨 hotels\n {2}• Pine Inn[^\n]*$/);
  }
  expect(resolveBookingRef(hotels, "#1", "hotel").block).toBe(visible);
  expect(resolveBookingRef(hotels, "1", "hotel").block).toBe(visible);
  for (const block of [unnamed, missingName, missingPlace]) {
    expect(resolveBookingRef(hotels, `id:${block.id}`, "hotel").block).toBe(block);
  }
  for (const ref of ["#2", "2", "Missing", " "]) {
    expect(() => resolveBookingRef(hotels, ref, "hotel")).toThrow(
      /Existing hotels\n {2}hotel \(unnamed\) .*\[id:80\]\n {2}hotel \(unnamed\) .*\[id:81\]\n {2}hotel \(unnamed\) .*\[id:82\]\n {2}1\. hotel Pine Inn .*\[id:83\]$/,
    );
  }
  visible.id = unnamed.id;
  expect(() => resolveBookingRef(hotels, "id:80", "hotel")).toThrow(
    /matches 2 hotels\.[\s\S]*hotel \(unnamed\) .*\[duplicate id\][\s\S]*\n {2}1\. hotel Pine Inn .*\[duplicate id\]$/,
  );
});

it("shows strict hotel indices in full and day-filtered trip views", async () => {
  const undated = hotel(81, "River Lodge", null);
  const hotels = bookingTrip(
    { type: "hotels", blocks: [hotel(80, "Pine Inn", "2026-12-14"), hotel(82, "", null)] },
    {
      type: "normal",
      blocks: [{ id: 83, type: "place", place: place("Museum") }, undated],
    },
    { type: "normal", blocks: [hotel(84, "Day Inn", null)] },
  );
  Object.assign(hotels.itinerary.sections[2]!, { mode: "dayPlan", date: "2026-12-14" });
  const { ctx } = mockBookingContext(hotels);
  const args = { trip_key: hotels.key };

  expect(resolveBookingRef(hotels, "#2", "hotel").block).toBe(undated);
  for (const response_format of ["concise", "detailed"] as const) {
    const full = await getTrip(ctx, { ...args, response_format });
    expect(full.content[0]!.text).toMatch(/• \[hotel #1\] Pine Inn[^\n]*\n/);
    expect(full.content[0]!.text).toContain("• Museum\n  • [hotel #2] River Lodge");
    expect(full.content[0]!.text).toContain("• [hotel #3] Day Inn");

    const day = await getTrip(ctx, { ...args, response_format, day: "day 1" });
    expect(day.content[0]!.text).toMatch(/\n• \[hotel #3\] Day Inn$/);
  }
});

it("counts transit legs with missing station names in trip listing order", () => {
  const unnamed = leg(91, "Missing", "Bay");
  Reflect.deleteProperty(unnamed.depart!.place!, "name");
  const next = leg(92, "Oak", "Lake");
  const transit = bookingTrip({ type: "transit", blocks: [unnamed, next] });

  expect(formatTrip(transit, "concise")).toContain("? → Bay");
  expect(resolveBookingRef(transit, "Bay", "transit").block).toBe(unnamed);
  expect(resolveBookingRef(transit, "#2", "transit").block).toBe(next);
});

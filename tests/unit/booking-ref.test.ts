import { expect, it } from "vitest";
import { formatTrip } from "../../src/formatters/trip-summary.ts";
import { resolveBookingRef } from "../../src/resolvers/booking-ref.ts";
import type { PlaceBlock, TransitBlock } from "../../src/types.ts";
import { bookingTrip, place } from "./helpers/booking-fixtures.ts";

function hotel(id: number, name: string, checkIn: string): PlaceBlock {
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

it("lists ambiguous candidates with their original indices and IDs", () => {
  expect(() => resolveBookingRef(trip, "Bay", "transit")).toThrow(
    expect.objectContaining({
      code: "booking_ambiguous",
      message: expect.stringMatching(
        /Use #<index> or id:<id>\.\n {2}1\. train .*Hill Station -> Bay .*\[id:91\]\n {2}2\. train .*Bay -> Lake .*\[id:90\]$/,
      ),
    }),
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
      /Existing hotels\n {2}1\. hotel Pine Inn .*\[id:83\]$/,
    );
  }
  visible.id = unnamed.id;
  expect(() => resolveBookingRef(hotels, "id:80", "hotel")).toThrow(
    /\n {2}hotel \(unnamed\) .*\[id:80\]\n {2}1\. hotel Pine Inn .*\[id:80\]$/,
  );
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

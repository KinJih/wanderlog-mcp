import { expect, it } from "vitest";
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
  ["hotel", "2", 80],
  ["hotel", "id:81", 81],
  ["transit", "  harbor  PIER ", 92],
  ["transit", "  HARBOR  PIER\t ->  oak  station ", 92],
  ["transit", "Oak Station→Hill Station", 93],
  ["transit", "Lake", 90],
  ["transit", "#3", 93],
  ["transit", "4", 90],
  ["transit", "id:91", 91],
] as const)("selects a %s by %j", (kind, ref, id) => {
  expect(resolveBookingRef(trip, ref, kind).block.id).toBe(id);
});

it("lists ambiguous candidates with their original indices and IDs", () => {
  expect(() => resolveBookingRef(trip, "Bay", "transit")).toThrow(
    expect.objectContaining({
      code: "booking_ambiguous",
      message: expect.stringMatching(
        /Use the list index or id:<id>\.\n {2}2\. train .*Hill Station -> Bay .*\[id:91\]\n {2}4\. train .*Bay -> Lake .*\[id:90\]$/,
      ),
    }),
  );
});

it.each(["the train", "Hill", "Oak -> Hill Station", "5", "id:80", " \t "])(
  "lists the transit legs in stable order when %j cannot select one",
  (ref) => {
    expect(() => resolveBookingRef(trip, ref, "transit")).toThrow(
      expect.objectContaining({
        code: "booking_not_found",
        message: expect.stringMatching(
          /\n {2}1\. .*\[id:92\]\n {2}2\. .*\[id:91\]\n {2}3\. .*\[id:93\]\n {2}4\. .*\[id:90\]$/,
        ),
      }),
    );
  },
);

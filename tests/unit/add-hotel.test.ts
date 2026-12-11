import { expect, it } from "vitest";
import { z } from "zod";
import { addHotel, addHotelInputSchema } from "../../src/tools/add-hotel.ts";
import { bookingTrip, mockBookingContext, place } from "./helpers/booking-fixtures.ts";

const existing = { id: 10, type: "place", place: place("Existing Hotel") } as const;

it.each([
  { hasHotels: true, confirmation: "00123", expected: "00123" },
  { hasHotels: false, confirmation: undefined, expected: null },
  { hasHotels: true, confirmation: "", expected: null },
])(
  "adds a hotel with confirmation number $confirmation",
  async ({ hasHotels, confirmation, expected }) => {
    const trip = hasHotels ? bookingTrip({ type: "hotels", blocks: [existing] }) : bookingTrip();
    const { ctx, entry } = mockBookingContext(trip);
    const args = z.object(addHotelInputSchema).parse({
      trip_key: "k",
      hotel: "Test Hotel",
      check_in: "2026-05-06",
      check_out: "2026-05-08",
      ...(confirmation === undefined ? {} : { confirmation_number: confirmation }),
    });

    const result = await addHotel(ctx, args);

    expect(result.isError).toBeUndefined();
    const sections = entry.snapshot.itinerary.sections.filter(({ type }) => type === "hotels");
    expect(sections).toHaveLength(1);
    expect(sections[0]!.blocks).toHaveLength(hasHotels ? 2 : 1);
    expect(sections[0]!.blocks.at(-1)).toMatchObject({
      place: place("Test Hotel"),
      imageKeys: ["test-photo"],
      hotel: { checkIn: args.check_in, checkOut: args.check_out, confirmationNumber: expected },
    });
  },
);

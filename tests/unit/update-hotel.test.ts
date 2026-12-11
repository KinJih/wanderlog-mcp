import { expect, it } from "vitest";
import { updateHotel } from "../../src/tools/update-hotel.ts";
import type { PlaceBlock } from "../../src/types.ts";
import { bookingTrip, mockBookingContext, place } from "./helpers/booking-fixtures.ts";

const original = {
  id: 123,
  type: "place",
  place: place("Garden Hotel"),
  hotel: {
    checkIn: "2028-02-28",
    checkOut: "2028-03-02",
    travelerNames: ["Ada", "Sam"],
    confirmationNumber: "OLD123",
    roomType: "Twin",
  },
  text: { ops: [{ insert: "Keep this note\n" }] },
} satisfies PlaceBlock & { hotel: { roomType: string } };
const args = { trip_key: "k", hotel: "Garden Hotel" };

function setup(block: PlaceBlock = original) {
  return mockBookingContext(
    bookingTrip({ type: "hotels", blocks: [block] }, { type: "normal", blocks: [] }),
  );
}

it("updates one date and preserves the rest of the booking", async () => {
  const { ctx, entry } = setup();
  const result = await updateHotel(ctx, { ...args, check_in: "2028-02-29" });

  expect(result.content[0]!.text).toBe("Updated hotel Garden Hotel.");
  expect(entry.snapshot.itinerary.sections[0]!.blocks[0]).toEqual({
    ...original,
    hotel: { ...original.hotel, checkIn: "2028-02-29" },
  });
});

it.each([
  [{ check_in: "2028-03-02" }, /must be after check_in/],
  [{ check_out: "2028-02-30" }, /Invalid check_out/],
  [{}, /at least one edit field/],
] as const)("rejects edits %j before saving", async (edit, message) => {
  const { ctx, submit } = setup();
  const result = await updateHotel(ctx, { ...args, ...edit });

  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toMatch(message);
  expect(submit).not.toHaveBeenCalled();
});

it("replaces the guest list and confirmation number, then clears them", async () => {
  const { ctx, entry } = setup();
  const edit = { ...args, hotel: "id:123" };
  const guests = ["Sam", "Ada"];

  expect(
    (await updateHotel(ctx, { ...edit, traveler_names: guests, confirmation_number: "00123" }))
      .isError,
  ).toBeUndefined();
  expect(entry.snapshot.itinerary.sections[0]!.blocks[0]).toHaveProperty("hotel", {
    ...original.hotel,
    travelerNames: guests,
    confirmationNumber: "00123",
  });
  expect(
    (await updateHotel(ctx, { ...edit, traveler_names: [], confirmation_number: "" })).isError,
  ).toBeUndefined();
  expect(entry.snapshot.itinerary.sections[0]!.blocks[0]).toHaveProperty("hotel", {
    ...original.hotel,
    travelerNames: [],
    confirmationNumber: null,
  });
});

it.each([undefined, null])(
  "verifies requested fields after initializing %s metadata",
  async (hotel) => {
    const { ctx, refreshAfterSubmit } = setup({ ...original, hotel });
    refreshAfterSubmit((saved) => {
      const block = saved.itinerary.sections[0]!.blocks[0] as PlaceBlock;
      block.hotel!.travelerNames.push("A collaborator's guest");
    });

    const result = await updateHotel(ctx, { ...args, check_out: "2028-03-02" });
    expect(result.content[0]!.text).toBe("Updated hotel Garden Hotel.");
  },
);

it("verifies the original ID after a concurrent move", async () => {
  const { ctx, refreshAfterSubmit } = setup();
  refreshAfterSubmit((saved) => {
    const [previous, next] = saved.itinerary.sections;
    const edited = previous!.blocks.pop() as PlaceBlock;
    previous!.blocks.push({ ...edited, id: 124 });
    next!.blocks.push(structuredClone(original));
  });

  const result = await updateHotel(ctx, { ...args, confirmation_number: "NEW" });

  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toContain("write could not be verified");
});

it("refuses to update a hotel whose ID is shared by a non-booking block", async () => {
  const { ctx, entry, submit } = setup();
  entry.snapshot.itinerary.sections[1]!.blocks.push({
    id: original.id,
    type: "place",
    place: place("Museum"),
  });

  const result = await updateHotel(ctx, { ...args, confirmation_number: "NEW" });

  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toContain("block ID 123 is shared by multiple blocks");
  expect(submit).not.toHaveBeenCalled();
});

it.each([undefined, "123", 1.5])("rejects block ID %j before saving", async (id) => {
  const { ctx, submit } = setup({ ...original, id: id as number });
  const result = await updateHotel(ctx, { ...args, hotel: "#1", confirmation_number: "NEW" });

  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toContain("missing or invalid block ID");
  expect(submit).not.toHaveBeenCalled();
});

it("updates a hidden hotel by ID even when its place is absent", async () => {
  const block: PlaceBlock = { ...original };
  Reflect.deleteProperty(block, "place");
  const { ctx, entry } = setup(block);
  const result = await updateHotel(ctx, { ...args, hotel: "id:123", confirmation_number: "NEW" });

  expect(result.content[0]!.text).toBe("Updated hotel id:123.");
  expect(entry.snapshot.itinerary.sections[0]!.blocks[0]).toHaveProperty("hotel", {
    ...original.hotel,
    confirmationNumber: "NEW",
  });
});

it("invalidates the cache when a duplicate hotel ID appears after submission", async () => {
  const { ctx, cache, refreshAfterSubmit } = setup();
  refreshAfterSubmit((saved) => {
    saved.itinerary.sections[1]!.blocks.push(structuredClone(original));
  });

  const result = await updateHotel(ctx, { ...args, confirmation_number: "NEW" });

  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toContain("write could not be verified");
  expect(cache.invalidate).toHaveBeenCalledTimes(2);
});

it("reports a conflicting checkout date introduced during submission", async () => {
  const { ctx, refreshAfterSubmit } = setup();
  refreshAfterSubmit((saved) => {
    const block = saved.itinerary.sections[0]!.blocks[0] as PlaceBlock;
    block.hotel!.checkOut = "2028-02-29";
  });

  const result = await updateHotel(ctx, { ...args, check_in: "2028-02-29" });

  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toContain("booking now has conflicting dates");
});

it("reports a saved write when the post-submit refresh fails", async () => {
  const { ctx, client, cache, submit } = setup();
  submit.mockImplementationOnce(async () => {
    client.version += 2;
    cache.getEntry.mockRejectedValueOnce(new Error("Could not read the trip"));
  });

  const result = await updateHotel(ctx, { ...args, confirmation_number: "NEW" });

  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toContain(
    "Wanderlog saved the write, but the updated trip could not be verified.",
  );
  expect(result.content[0]!.text).toContain(
    "Re-read the trip with wanderlog_get_trip before retrying to avoid a duplicate write.",
  );
  expect(submit).toHaveBeenCalledTimes(1);
});

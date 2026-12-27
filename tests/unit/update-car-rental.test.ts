import { expect, it } from "vitest";
import { updateCarRental } from "../../src/tools/update-transit.ts";
import type { RentalCarBlock } from "../../src/types.ts";
import { bookingTrip, mockBookingContext, place } from "./helpers/booking-fixtures.ts";

const car = {
  type: "rentalCar",
  id: 110,
  pickUp: { date: "2026-05-03", time: "12:00", place: place("Airport") },
  dropOff: { date: "2026-05-04", time: "09:00", place: place("Downtown"), counter: "C" },
  confirmationNumber: "001",
  attachments: [{ name: "voucher" }],
} satisfies RentalCarBlock & { dropOff: { counter: string } };
const args = { trip_key: "k", rental: "#1" };
function setup(...blocks: RentalCarBlock[]) {
  return mockBookingContext(
    bookingTrip(
      { type: "transit", blocks: [{ id: 20, type: "train" }] },
      { type: "rentalCars", blocks },
    ),
  );
}
it("patches a rental by route without overwriting other fields", async () => {
  const { ctx, entry, submit } = setup(car);
  const edit = {
    ...args,
    rental: "airport → downtown",
    dropoff_location: "Hotel",
    pickup_time: "13:00",
    confirmation_number: "",
  };
  expect((await updateCarRental(ctx, edit)).isError).toBeUndefined();
  const saved = entry.snapshot.itinerary.sections[1]!.blocks[0]!;
  expect(saved).toEqual({
    id: 110,
    type: "rentalCar",
    attachments: car.attachments,
    pickUp: { ...car.pickUp, time: "13:00" },
    dropOff: { ...car.dropOff, place: place("Hotel") },
  });
  expect(submit).toHaveBeenCalledTimes(1);
  expect(
    (await updateCarRental(ctx, { ...args, rental: "id:110", confirmation_number: "0004" }))
      .isError,
  ).toBeUndefined();
  expect(entry.snapshot.itinerary.sections[1]!.blocks[0]).toHaveProperty(
    "confirmationNumber",
    "0004",
  );
});
it("avoids writing unchanged fields, invalid dates, reversed times or empty edits", async () => {
  const { ctx, submit } = setup(car);
  expect(
    (await updateCarRental(ctx, { ...args, confirmation_number: "001" })).isError,
  ).toBeUndefined();
  for (const patch of [
    {},
    { pickup_date: "2026-02-30" },
    { dropoff_date: "2026-05-03" },
    { pickup_time: "25:00" },
  ]) {
    expect((await updateCarRental(ctx, { ...args, ...patch })).isError).toBe(true);
  }
  expect(submit).not.toHaveBeenCalled();
});
it("disambiguates rental cars and rejects duplicate block IDs", async () => {
  const { ctx, submit, entry } = setup(car, { ...structuredClone(car), id: 111 });
  expect(
    (await updateCarRental(ctx, { ...args, rental: "Airport", pickup_time: "11:00" })).isError,
  ).toBe(true);
  expect(submit).not.toHaveBeenCalled();
  expect(
    (await updateCarRental(ctx, { ...args, rental: "#2", pickup_time: "11:00" })).isError,
  ).toBeUndefined();
  expect(entry.snapshot.itinerary.sections[1]!.blocks[0]).toEqual(car);
  const dup = setup(car, car);
  expect((await updateCarRental(dup.ctx, { ...args, dropoff_time: "10:00" })).isError).toBe(true);
  expect(dup.submit).not.toHaveBeenCalled();
});
it("detects a conflicting concurrent pickup time", async () => {
  const { ctx, refreshAfterSubmit } = setup(car);
  refreshAfterSubmit((saved) => {
    (saved.itinerary.sections[1]!.blocks[0] as RentalCarBlock).pickUp = {
      date: "2026-05-04",
      time: "11:00",
    };
  });
  expect((await updateCarRental(ctx, { ...args, dropoff_time: "10:00" })).isError).toBe(true);
});

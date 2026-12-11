import { expect, it } from "vitest";
import { updateTransit } from "../../src/tools/update-transit.ts";
import type { TransitBlock } from "../../src/types.ts";
import { bookingTrip, mockBookingContext, place } from "./helpers/booking-fixtures.ts";

const original = {
  id: 123,
  type: "train",
  carrier: "Example Rail",
  confirmationNumber: "OLD123",
  depart: { date: "2026-12-12", time: "10:00", place: place("Old Central"), platform: "5" },
  arrive: { date: "2026-12-13", time: "12:00", place: place("Old Terminal") },
  text: { ops: [{ insert: "Keep this note\n" }] },
} satisfies TransitBlock & { depart: { platform: string } };
const args = { trip_key: "k", transit: "#1" };

function setup(...blocks: TransitBlock[]) {
  return mockBookingContext(
    bookingTrip({ type: "transit", blocks }, { type: "normal", blocks: [] }),
  );
}

it("clears and then restores a confirmation number with leading zeroes", async () => {
  const { ctx, entry } = setup(original);
  const edit = { ...args, transit: "Old Central -> Old Terminal" };

  expect((await updateTransit(ctx, { ...edit, confirmation_number: "" })).isError).toBeUndefined();
  expect(entry.snapshot.itinerary.sections[0]!.blocks[0]).not.toHaveProperty("confirmationNumber");
  expect(
    (await updateTransit(ctx, { ...edit, confirmation_number: "00123" })).isError,
  ).toBeUndefined();
  expect(entry.snapshot.itinerary.sections[0]!.blocks[0]).toEqual({
    ...original,
    confirmationNumber: "00123",
  });
});

it("saves the actual arrival date on an overnight leg", async () => {
  const { ctx, entry } = setup({
    ...original,
    arrive: { ...original.arrive, date: original.depart.date },
  });

  const result = await updateTransit(ctx, {
    ...args,
    depart_time: "23:50",
    arrive_date: "2026-12-13",
    arrive_time: "00:10",
  });

  expect(result.isError).toBeUndefined();
  expect(entry.snapshot.itinerary.sections[0]!.blocks[0]).toEqual({
    ...original,
    depart: { ...original.depart, time: "23:50" },
    arrive: { ...original.arrive, date: "2026-12-13", time: "00:10" },
  });
});

it.each([
  ["2026-12-12", "09:59", false, /must be on or after/],
  ["2026-12-11", "08:00", true, undefined],
  ["2026-12-11", "07:59", true, /more than 26 hours/],
  ["2026-02-30", "09:00", true, /Invalid arrive_date/],
] as const)(
  "checks arrival %s %s with reversal allowed = %s",
  async (arrive_date, arrive_time, allow_local_time_reversal, error) => {
    const { ctx, entry, submit } = setup(original);

    const result = await updateTransit(ctx, {
      ...args,
      arrive_date,
      arrive_time,
      allow_local_time_reversal,
    });

    if (error) {
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toMatch(error);
      expect(submit).not.toHaveBeenCalled();
    } else {
      expect(result.isError).toBeUndefined();
      expect(entry.snapshot.itinerary.sections[0]!.blocks[0]).toHaveProperty("arrive", {
        ...original.arrive,
        date: arrive_date,
        time: arrive_time,
      });
    }
  },
);

it("uses the available clock to bound reversal when an endpoint lacks a time", async () => {
  const { ctx } = setup({
    ...original,
    depart: { date: "2026-12-13" },
    arrive: { date: "2026-12-11" },
  });
  const edit = { ...args, allow_local_time_reversal: true };

  const tooEarly = await updateTransit(ctx, { ...edit, arrive_time: "21:59" });
  expect(tooEarly.isError).toBe(true);
  expect(tooEarly.content[0]!.text).toContain("more than 26 hours");
  expect((await updateTransit(ctx, { ...edit, arrive_time: "22:00" })).isError).toBeUndefined();
});

it.each([undefined, null])(
  "updates a station and time on an endpoint stored as %s",
  async (arrive) => {
    const { ctx, entry } = setup({ ...original, arrive });

    const result = await updateTransit(ctx, { ...args, to: "New Terminal", arrive_time: "09:00" });

    expect(result.content[0]!.text).toBe("Updated train (Old Central → New Terminal).");
    expect(entry.snapshot.itinerary.sections[0]!.blocks[0]).toHaveProperty("arrive", {
      place: place("New Terminal"),
      time: "09:00",
    });
  },
);

it.each([true, false])(
  "pins the selected ID through station lookup (original still exists: %s)",
  async (moved) => {
    const { ctx, entry, rest, submit } = setup(original);
    const replacement = { ...structuredClone(original), id: 124 };
    rest.getPlaceDetails.mockImplementationOnce(async (name) => {
      const [previous, next] = entry.snapshot.itinerary.sections;
      const [selected] = previous!.blocks.splice(0, 1, replacement);
      if (moved) next!.blocks.push(selected!);
      return place(name);
    });

    const result = await updateTransit(ctx, { ...args, transit: "1", from: "New Central" });

    const [previous, next] = entry.snapshot.itinerary.sections;
    expect(previous!.blocks).toEqual([replacement]);
    if (moved) {
      expect(result.content[0]!.text).toBe("Updated train (New Central → Old Terminal).");
      expect(next!.blocks).toEqual([
        { ...original, depart: { ...original.depart, place: place("New Central") } },
      ]);
    } else {
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain("Transit booking moved or was removed");
      expect(submit).not.toHaveBeenCalled();
    }
  },
);

it.each(["before editing", "during station lookup"] as const)(
  "refuses to update a transit booking when a duplicate ID appears %s",
  async (timing) => {
    const { ctx, entry, rest, submit } = setup(original);
    const addDuplicate = () => {
      entry.snapshot.itinerary.sections[0]!.blocks.push(structuredClone(original));
    };
    const from = timing === "during station lookup" ? "New Central" : undefined;
    if (from) {
      rest.getPlaceDetails.mockImplementationOnce(async (name) => {
        addDuplicate();
        return place(name);
      });
    } else {
      addDuplicate();
    }

    const result = await updateTransit(ctx, { ...args, from, carrier: "New Rail" });

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("block ID 123 is shared by multiple blocks");
    expect(submit).not.toHaveBeenCalled();
  },
);

it.each([
  [undefined, "New Central"],
  [undefined, undefined],
  ["123", "New Central"],
  [1.5, undefined],
] as const)("rejects block ID %j before lookup or save (from: %j)", async (id, from) => {
  const { ctx, rest, submit } = setup({ ...original, id: id as number }, { ...original, id: 124 });

  const result = await updateTransit(ctx, { ...args, from, carrier: "New Rail" });

  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toContain("missing or invalid block ID");
  expect(rest.searchPlacesAutocomplete).not.toHaveBeenCalled();
  expect(rest.getPlaceDetails).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
});

it("invalidates the cache when a duplicate transit ID appears after submission", async () => {
  const { ctx, cache, refreshAfterSubmit } = setup(original);
  refreshAfterSubmit((saved) => {
    saved.itinerary.sections[1]!.blocks.push(structuredClone(original));
  });

  const result = await updateTransit(ctx, { ...args, carrier: "New Rail" });

  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toContain("write could not be verified");
  expect(cache.invalidate).toHaveBeenCalledTimes(2);
});

it("verifies a moved booking by ID after submission", async () => {
  const { ctx, refreshAfterSubmit } = setup(original);
  refreshAfterSubmit((saved) => {
    const [previous, next] = saved.itinerary.sections;
    const moved = previous!.blocks.pop() as TransitBlock;
    previous!.blocks.push({ ...original, id: 124 });
    next!.blocks.push({
      ...moved,
      arrive: { ...moved.arrive, place: place("Refreshed Terminal") },
    });
  });

  const result = await updateTransit(ctx, { ...args, carrier: "New Rail" });

  expect(result.content[0]!.text).toBe("Updated train (Old Central → Refreshed Terminal).");
});

it("rechecks the reversal bound after a concurrent departure-time edit", async () => {
  const { ctx, refreshAfterSubmit } = setup(original);
  refreshAfterSubmit((saved) => {
    const block = saved.itinerary.sections[0]!.blocks[0] as TransitBlock;
    block.depart!.time = "10:01";
  });

  const result = await updateTransit(ctx, {
    ...args,
    arrive_date: "2026-12-11",
    arrive_time: "08:00",
    allow_local_time_reversal: true,
  });

  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toContain("booking now has conflicting dates");
  expect(result.content[0]!.text).toContain("more than 26 hours");
});

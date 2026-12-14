import { expect, it, vi } from "vitest";
import { setBudget, setBudgetInputSchema } from "../../src/tools/set-budget.ts";
import { budgetTrip } from "../fixtures/budget-trip.ts";
import { mockBookingContext } from "./helpers/booking-fixtures.ts";

it.each(["create", "insert", "replace", "clear"])("%s budget limit", async (mode) => {
  const { ctx, entry, submit } = mockBookingContext(budgetTrip);
  const rest = vi.fn();
  ctx.rest = new Proxy(ctx.rest, { get: () => rest });
  const itinerary = entry.snapshot.itinerary;
  const original = structuredClone(itinerary.budget);
  if (mode === "create") delete itinerary.budget;
  if (mode === "replace" || mode === "clear")
    itinerary.budget!.amount = { amount: 50, currencyCode: "EUR" };
  const amount = mode === "clear" ? 0 : 75;
  const result = await setBudget(ctx, { trip_key: budgetTrip.key, amount, currency: "usd" });
  expect(result).not.toHaveProperty("isError");
  expect(entry.snapshot.itinerary.budget).toEqual({
    ...(mode === "create" ? { expenses: [], payments: [], simplifyDebt: false } : original),
    amount: { amount, currencyCode: "USD" },
  });
  expect(submit).toHaveBeenCalledExactlyOnceWith([
    expect.objectContaining({
      p: mode === "create" ? ["itinerary", "budget"] : ["itinerary", "budget", "amount"],
    }),
  ]);
  expect(rest).not.toHaveBeenCalled();
});

it.each([{ amount: 1, currencyCode: "USD" }, { amount: 0, currencyCode: "JPY" }, undefined])(
  "verifies cleared amount and currency against refreshed snapshot %j",
  async (saved) => {
    const { ctx, refreshAfterSubmit } = mockBookingContext(budgetTrip);
    refreshAfterSubmit((t) => {
      t.itinerary.budget!.amount = saved;
    });
    expect(
      await setBudget(ctx, { trip_key: budgetTrip.key, amount: 0, currency: "USD" }),
    ).toMatchObject({ isError: true });
  },
);
it("validates amount and currency", () => {
  expect(setBudgetInputSchema.amount.safeParse(-1).success).toBe(false);
  expect(setBudgetInputSchema.currency.safeParse("ZZZ").success).toBe(false);
});

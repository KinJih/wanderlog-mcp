// Adapted from ajivatthamaka/wanderlog-mcp commit ee69ae2 (MIT)
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import type { TripPlan } from "../types.js";
import { budgetCurrency, budgetError, emptyBudget, inline } from "./expenses-shared.js";
import { submitOp } from "./shared.js";

export const setBudgetInputSchema = {
  trip_key: z.string().min(1),
  amount: z
    .number()
    .nonnegative()
    .describe("Trip limit. Zero clears it by storing zero in the supplied currency."),
  currency: budgetCurrency.describe("ISO 4217 currency code, e.g. USD."),
};
export const setBudgetDescription =
  "Set the trip budget limit without changing expenses. To clear the limit, store zero in the specified currency.";

export function buildSetBudgetOps(trip: TripPlan, amount: number, currencyCode: string): Json0Op[] {
  const next = { amount, currencyCode };
  const budget = trip.itinerary.budget;
  if (!budget) return [{ p: ["itinerary", "budget"], oi: { ...emptyBudget(), amount: next } }];
  const p = ["itinerary", "budget", "amount"];
  return [budget.amount === undefined ? { p, oi: next } : { p, od: budget.amount, oi: next }];
}

export async function setBudget(
  ctx: AppContext,
  args: { trip_key: string; amount: number; currency: string },
) {
  try {
    const currency = args.currency.toUpperCase();
    const title = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      await submit(buildSetBudgetOps(entry.snapshot, args.amount, currency));
      const saved = entry.snapshot.itinerary.budget?.amount;
      if (saved?.amount !== args.amount || saved.currencyCode !== currency)
        throw new WanderlogError("Budget limit could not be verified", "stale_target");
      return inline(entry.snapshot.title);
    });
    const text =
      args.amount === 0
        ? `Cleared the budget limit for "${title}" (${currency} 0).`
        : `Set the budget for "${title}" to ${currency} ${args.amount}.`;
    return { content: [{ type: "text" as const, text }] };
  } catch (err) {
    return budgetError(err);
  }
}

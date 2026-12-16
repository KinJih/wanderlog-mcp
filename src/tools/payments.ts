import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { BudgetPayment } from "../types.js";
import {
  budgetCurrency,
  budgetError,
  emptyBudget,
  fractionDigits,
  minor,
  registered,
  resolveMember,
} from "./expenses-shared.js";
import { submitOp } from "./shared.js";

const trip_key = z.string().min(1);
const paymentFields = {
  trip_key,
  from: z.string().trim().min(1).describe("Username of the member making the repayment."),
  to: z.string().trim().min(1).describe("Username of the member receiving it."),
  amount: z.number().positive(),
  currency: budgetCurrency,
};
export const addPaymentInputSchema = {
  ...paymentFields,
  allow_duplicate: z
    .boolean()
    .optional()
    .describe("Only set after confirming a second identical payment."),
};
export const removePaymentInputSchema = {
  ...paymentFields,
  paid_at: z
    .string()
    .min(1)
    .optional()
    .describe("Exact timestamp from list_expenses to distinguish repeated payments."),
};
export const setSimplifyDebtInputSchema = { trip_key, enabled: z.boolean() };
export const addPaymentDescription =
  "Record a settle-up payment between two registered trip members. No money is transferred. Repeated payments need explicit confirmation.";
export const removePaymentDescription =
  "Delete one recorded repayment by sender, recipient, currency and amount. Use paid_at to narrow duplicate matches.";
export const setSimplifyDebtDescription =
  "Enable or disable Wanderlog's debt simplification setting without altering payments or expenses.";

type AddArgs = z.infer<z.ZodObject<typeof addPaymentInputSchema>>;
type RemoveArgs = z.infer<z.ZodObject<typeof removePaymentInputSchema>>;
const success = (text: string) => ({ content: [{ type: "text" as const, text }] });
function stale(): never {
  throw new WanderlogError(
    "Could not verify the saved budget. Read it again before retrying.",
    "stale_target",
  );
}

export function addPayment(ctx: AppContext, args: AddArgs) {
  return editPayment(ctx, args, "add");
}
export function removePayment(ctx: AppContext, args: RemoveArgs) {
  return editPayment(ctx, args, "remove");
}
async function editPayment(ctx: AppContext, args: AddArgs & RemoveArgs, action: "add" | "remove") {
  try {
    const { from, to, amount, currency, trip_key } = z.object(paymentFields).parse(args);
    const currencyCode = currency.toUpperCase();
    const units = minor(currencyCode, amount);
    if (!Number.isSafeInteger(units) || units / 10 ** fractionDigits(currencyCode) !== amount)
      throw new WanderlogValidationError("Use a positive amount within the currency's precision.");
    return await submitOp(ctx, trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const sender = resolveMember(trip, from),
        recipient = resolveMember(trip, to);
      if (sender === recipient) throw new WanderlogValidationError("Choose two different members.");
      const budget = trip.itinerary.budget;
      const payments = budget?.payments ?? [];
      const matches = payments
        .map((p, index) => ({ p, index }))
        .filter(
          ({ p }) =>
            registered(p.fromUser) &&
            p.fromUser.id === sender &&
            registered(p.toUser) &&
            p.toUser.id === recipient &&
            p.amount?.currencyCode?.toUpperCase() === currencyCode &&
            p.amount.amount === amount &&
            (action === "add" || args.paid_at === undefined || args.paid_at === p.paidAt),
        );
      const path = ["itinerary", "budget", "payments"];
      const expected = structuredClone(payments);
      if (action === "add") {
        if (matches.length && args.allow_duplicate !== true)
          throw new WanderlogValidationError(
            "Matching payment already exists. Confirm before using allow_duplicate.",
          );
        const payment: BudgetPayment = {
          fromUser: { type: "registered", id: sender },
          toUser: { type: "registered", id: recipient },
          amount: { amount, currencyCode },
          paidAt: new Date().toISOString(),
        };
        expected.push(payment);
        if (!budget)
          await submit([
            { p: ["itinerary", "budget"], oi: { ...emptyBudget(), payments: [payment] } },
          ]);
        else if (!budget.payments) await submit([{ p: path, oi: [payment] }]);
        else await submit([{ p: [...path, payments.length], li: payment }]);
      } else {
        if (!matches.length) throw new WanderlogValidationError("No matching payment.");
        if (matches.length !== 1)
          throw new WanderlogValidationError(
            "Multiple matching payments. Supply a unique paid_at from list_expenses.",
          );
        const { index, p } = matches[0]!;
        expected.splice(index, 1);
        await submit([{ p: [...path, index], ld: p }]);
      }
      if (!isDeepStrictEqual(entry.snapshot.itinerary.budget?.payments, expected)) stale();
      return success(
        `${action === "add" ? "Recorded" : "Removed"} payment of ${currencyCode} ${amount}.`,
      );
    });
  } catch (err) {
    return budgetError(err);
  }
}

export async function setSimplifyDebt(
  ctx: AppContext,
  args: { trip_key: string; enabled: boolean },
) {
  try {
    const { enabled, trip_key } = z.object(setSimplifyDebtInputSchema).parse(args);
    return await submitOp(ctx, trip_key, async (entry, submit) => {
      const budget = entry.snapshot.itinerary.budget;
      const od = budget?.simplifyDebt;
      if (od === enabled) return success("Debt simplification already matches.");
      const p = ["itinerary", "budget", "simplifyDebt"];
      if (!budget)
        await submit([
          { p: ["itinerary", "budget"], oi: { ...emptyBudget(), simplifyDebt: enabled } },
        ]);
      else await submit([od === undefined ? { p, oi: enabled } : { p, oi: enabled, od }]);
      if (entry.snapshot.itinerary.budget?.simplifyDebt !== enabled) stale();
      return success(`Debt simplification ${enabled ? "enabled" : "disabled"}.`);
    });
  } catch (err) {
    return budgetError(err);
  }
}

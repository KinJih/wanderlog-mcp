import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { BudgetPayment } from "../types.js";
import {
  budgetCurrency,
  budgetError,
  emptyBudget,
  fractionDigits,
  inline,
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
    .describe("Exact timestamp from the matching candidates or list_expenses."),
  candidate_page: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Preview matching timestamps, 10 per page starting at 1. This never deletes a payment.",
    ),
};
export const setSimplifyDebtInputSchema = { trip_key, enabled: z.boolean() };
export const addPaymentDescription =
  "Record a settle-up payment between two registered trip members. No money is transferred. Repeated payments need explicit confirmation.";
export const removePaymentDescription =
  "Delete one recorded repayment by sender, recipient, currency and amount. Use candidate_page to preview matches. Omit candidate_page and supply a unique paid_at to remove a repeated payment.";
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

// Tolerate floating point noise (e.g. 0.1 + 0.2), never a real fractional cent.
function withinPrecision(value: number, canonical: number) {
  return Math.abs(value - canonical) <= Number.EPSILON * Math.abs(canonical);
}

function paymentCandidates(matches: { p: BudgetPayment }[], page: number) {
  const pageSize = 10;
  const pages = Math.ceil(matches.length / pageSize);
  if (page > pages)
    throw new WanderlogValidationError(`Choose candidate_page between 1 and ${pages}.`);
  const timestamps = matches
    .slice((page - 1) * pageSize, page * pageSize)
    .map(({ p }) =>
      typeof p.paidAt === "string" && p.paidAt ? inline(p.paidAt) : "(missing timestamp)",
    );
  return [
    `Matching payments (page ${page} of ${pages}): ${timestamps.join(", ")}.`,
    page < pages ? `Preview more with candidate_page=${page + 1}.` : "",
    "To remove one, omit candidate_page and supply a unique paid_at. If no timestamp distinguishes it, check Wanderlog.",
  ]
    .filter(Boolean)
    .join(" ");
}

export function addPayment(ctx: AppContext, args: AddArgs) {
  return editPayment(ctx, args, "add");
}
export function removePayment(ctx: AppContext, args: RemoveArgs) {
  return editPayment(ctx, args, "remove");
}
async function editPayment(ctx: AppContext, args: AddArgs & RemoveArgs, action: "add" | "remove") {
  try {
    const schema = action === "remove" ? removePaymentInputSchema : addPaymentInputSchema;
    const parsed: AddArgs & RemoveArgs = z.object(schema).parse(args);
    const { from, to, amount: input, currency, trip_key, paid_at, candidate_page } = parsed;
    const currencyCode = currency.toUpperCase();
    const units = minor(currencyCode, input);
    const amount = units / 10 ** fractionDigits(currencyCode);
    if (!Number.isSafeInteger(units) || units <= 0 || !withinPrecision(input, amount))
      throw new WanderlogValidationError("Use a positive amount within the currency's precision.");
    return await submitOp(ctx, trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const sender = resolveMember(trip, from),
        recipient = resolveMember(trip, to);
      if (sender === recipient) throw new WanderlogValidationError("Choose two different members.");
      const budget = trip.itinerary.budget;
      const payments = budget?.payments ?? [];
      const matchesPayment = (p: BudgetPayment) =>
        registered(p.fromUser) &&
        p.fromUser.id === sender &&
        registered(p.toUser) &&
        p.toUser.id === recipient &&
        typeof p.amount?.currencyCode === "string" &&
        p.amount.currencyCode.toUpperCase() === currencyCode &&
        Number.isFinite(p.amount.amount) &&
        minor(currencyCode, p.amount.amount) === units;

      const matches = payments
        .map((p, index) => ({ p, index }))
        .filter(({ p }) => matchesPayment(p) && (paid_at === undefined || paid_at === p.paidAt));
      const path = ["itinerary", "budget", "payments"];
      // A refresh may contain unrelated edits. Verify only this repayment, including
      // its timestamp, and account for an identical record already in the ledger.
      const countTarget = (rows: BudgetPayment[], timestamp: string | undefined) =>
        rows.filter(
          (p) =>
            matchesPayment(p) &&
            p.paidAt === timestamp &&
            (action === "remove" || withinPrecision(p.amount!.amount, amount)),
        ).length;
      let timestamp: string | undefined;
      let expected: number;
      if (action === "add") {
        if (matches.length && parsed.allow_duplicate !== true)
          throw new WanderlogValidationError(
            "Matching payment already exists. Confirm before using allow_duplicate.",
          );
        const payment: BudgetPayment = {
          fromUser: { type: "registered", id: sender },
          toUser: { type: "registered", id: recipient },
          amount: { amount, currencyCode },
          paidAt: new Date().toISOString(),
        };
        timestamp = payment.paidAt;
        expected = countTarget(payments, timestamp) + 1;
        if (!budget)
          await submit([
            { p: ["itinerary", "budget"], oi: { ...emptyBudget(), payments: [payment] } },
          ]);
        else if (!budget.payments) await submit([{ p: path, oi: [payment] }]);
        else await submit([{ p: [...path, payments.length], li: payment }]);
      } else {
        if (!matches.length) throw new WanderlogValidationError("No matching payment.");
        if (candidate_page !== undefined)
          return success(paymentCandidates(matches, candidate_page));
        if (matches.length !== 1) throw new WanderlogValidationError(paymentCandidates(matches, 1));
        const { index, p } = matches[0]!;
        if (!withinPrecision(p.amount!.amount, amount))
          throw new WanderlogValidationError(
            "Stored payment exceeds currency precision. Check it in Wanderlog before deleting.",
          );
        timestamp = p.paidAt;
        expected = 0;
        await submit([{ p: [...path, index], ld: p }]);
      }
      const saved = entry.snapshot.itinerary.budget?.payments;
      if (!saved || countTarget(saved, timestamp) !== expected) stale();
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

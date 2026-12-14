// Adapted from shaikhspeare/wanderlog-mcp PR #96 (d8bc9c7, Lucas Klaassen, MIT)
import { z } from "zod";
import type { AppContext } from "../context.js";
import {
  findExpenseMatches,
  inline,
  budgetError,
  formatCandidateList,
  formatPayments,
  budgetText,
} from "./expenses-shared.js";

export const listExpensesInputSchema = {
  trip_key: z.string().min(1).describe("The trip whose expenses to list."),
  description: z
    .string()
    .min(1)
    .optional()
    .describe("Optional case-insensitive substring to filter by expense description."),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
    .optional()
    .describe("Optional exact date filter, YYYY-MM-DD."),
  amount: z
    .number()
    .positive()
    .optional()
    .describe("Optional exact amount filter (e.g. 50, 12.50)."),
  currency: z
    .string()
    .min(3)
    .max(3)
    .optional()
    .describe("Optional ISO 4217 currency filter (e.g. 'USD'). Case-insensitive."),
};

export const listExpensesDescription = `
Lists budget expenses on a Wanderlog trip, newest entries last.

Each line shows the amount, currency, description, category, and date; on a trip shared with
others it also shows who paid and who it's split between. An unfiltered list ends with the
settle-up payments between trip members. Only registered contributors and editors are supported. Use the optional description / date / amount / currency
filters to narrow the list — handy for finding the exact expense to pass to
wanderlog_remove_expense or wanderlog_edit_expense when several are similar.

Returns a friendly message when the trip has no matching expenses.
`.trim();

type Args = {
  trip_key: string;
  description?: string;
  date?: string;
  amount?: number;
  currency?: string;
};

export async function listExpenses(
  ctx: AppContext,
  args: Args,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  try {
    const trip = await ctx.tripCache.get(args.trip_key);
    const matches = findExpenseMatches(trip, {
      description: args.description,
      date: args.date,
      amount: args.amount,
      currency: args.currency,
    });

    const filtered = args.description || args.date || args.amount !== undefined || args.currency;
    const payments = filtered ? [] : formatPayments(trip);
    const paymentsText = payments.length
      ? `\n\nSettle-up payments:\n${payments.map((p) => `  - ${p}`).join("\n")}`
      : "";
    if (matches.length === 0) {
      const text = filtered
        ? `No expenses match those filters in "${inline(trip.title)}".`
        : `No expenses logged in "${inline(trip.title)}" yet. Add one with wanderlog_add_expense.${paymentsText}`;
      return { content: [{ type: "text", text: budgetText(text) }] };
    }

    const lines = formatCandidateList(matches, 15, trip);
    const noun = matches.length === 1 ? "expense" : "expenses";
    return {
      content: [
        {
          type: "text",
          text: budgetText(
            `${matches.length} ${noun} in "${inline(trip.title)}":\n${lines}${paymentsText}`,
          ),
        },
      ],
    };
  } catch (err) {
    return budgetError(err);
  }
}

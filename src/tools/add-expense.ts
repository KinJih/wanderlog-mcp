// Adapted from shaikhspeare/wanderlog-mcp PR #96 (d8bc9c7, Lucas Klaassen, MIT)
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import { resolvePlaceRef } from "../resolvers/place-ref.js";
import { type Expense, isPlaceBlock } from "../types.js";
import {
  buildSplitWith,
  inline,
  budgetError,
  emptyBudget,
  formatPayerSplit,
  isSharedTrip,
  resolveMember,
} from "./expenses-shared.js";
import { generateBlockId, requireUserId, submitOp } from "./shared.js";

export const addExpenseInputSchema = {
  trip_key: z.string().min(1).describe("The trip to add the expense to."),
  amount: z.number().positive().describe("Cost amount (e.g. 50, 12.50)."),
  currency: z
    .string()
    .min(3)
    .max(3)
    .default("USD")
    .describe("ISO 4217 currency code (e.g. 'USD', 'JPY', 'EUR'). Defaults to USD."),
  category: z
    .enum([
      "food",
      "drinks",
      "groceries",
      "publicTransit",
      "carRental",
      "gas",
      "flights",
      "lodging",
      "sightseeing",
      "activities",
      "shopping",
      "other",
    ])
    .default("other")
    .describe("Expense category."),
  description: z
    .string()
    .min(1)
    .describe("What the expense is for (e.g. 'Lunch at Ichiran Ramen', 'Subway day pass')."),
  place: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional natural-language reference to link this expense to something in the trip — a place ('Sensō-ji', 'the hotel'), or a transit/rental reservation ('the ferry', 'the bus', 'the train', 'the rental car'). Omit to log an unlinked expense (counts toward the budget total but isn't attached).",
    ),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
    .optional()
    .describe("Date of the expense, YYYY-MM-DD. Defaults to today if omitted."),
  paid_by: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Who paid: a trip member's first name, full name, or username. Defaults to the logged-in user.",
    ),
  split_with: z
    .array(z.string().min(1))
    .optional()
    .describe(
      "Trip members to split the cost evenly between (first names, full names, or usernames). Omit to leave the expense unsplit.",
    ),
};

export const addExpenseDescription = `
Adds a budget expense to a Wanderlog trip. Optionally links the expense to a place so it shows up
on that place in the budget tracker; omit "place" to log a standalone (unlinked) expense.

Use this to give the trip a cost dimension — estimated meal costs, entrance fees, transport
passes, etc. If you link a place, it must already exist in the trip.

Only registered contributors and editors are supported for payer and split selection.
Returns confirmation with the expense amount and description.
`.trim();

type Args = {
  trip_key: string;
  amount: number;
  currency: string;
  category: string;
  description: string;
  place?: string;
  date?: string;
  paid_by?: string;
  split_with?: string[];
};

export async function addExpense(
  ctx: AppContext,
  args: Args,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  try {
    const expenseDate = args.date ?? new Date().toISOString().slice(0, 10);
    return await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const userId =
        args.paid_by !== undefined ? resolveMember(trip, args.paid_by) : requireUserId(ctx);
      if (!Number.isSafeInteger(userId))
        throw new WanderlogValidationError("Unsupported payer identity.");
      const splitWith = buildSplitWith(trip, args.split_with ?? []);
      let blockId: number | null = null;
      let associatedDate: string | null = null;
      if (args.place) {
        const resolved = resolvePlaceRef(trip, args.place);
        if (resolved.kind === "ambiguous") {
          const lines = resolved.candidates.slice(0, 10).map((c, i) => {
            const name = isPlaceBlock(c.block) ? c.block.place.name : `block #${c.block.id}`;
            const loc = c.section.date
              ? `day ${c.section.date}`
              : c.section.heading || "unscheduled";
            return `  ${i + 1}. ${inline(name)} (${inline(loc)})`;
          });
          if (resolved.candidates.length > 10)
            lines.push(`(${resolved.candidates.length - 10} more…)`);
          return {
            content: [
              {
                type: "text" as const,
                text: `Multiple places match "${inline(args.place)}":\n${lines.join("\n")}\n\nRetry with a more specific reference.`,
              },
            ],
          };
        }
        if (resolved.kind === "none") {
          throw new WanderlogError(
            `No place matching "${inline(args.place)}" found in "${inline(trip.title)}"`,
            "place_ref_not_found",
            {
              hint: "Add the place to the trip first with wanderlog_add_place, or omit 'place' to log an unlinked expense.",
              followUps: [
                `Call wanderlog_get_trip with trip_key "${inline(args.trip_key)}" to see existing places.`,
              ],
            },
          );
        }
        blockId = resolved.match.block.id;
        associatedDate = resolved.match.section.date;
      }
      const expense: Expense = {
        id: generateBlockId(),
        amount: {
          amount: args.amount,
          currencyCode: args.currency.toUpperCase(),
        },
        category: args.category,
        description: args.description,
        date: expenseDate,
        paidByUserId: userId,
        paidByUser: { type: "registered", id: userId },
        splitWith,
        blockId,
        associatedDate: associatedDate ?? expenseDate,
      };
      const budget = trip.itinerary.budget;
      let op: Json0Op;
      if (!budget)
        op = { p: ["itinerary", "budget"], oi: { ...emptyBudget(), expenses: [expense] } };
      else if (!budget.expenses) op = { p: ["itinerary", "budget", "expenses"], oi: [expense] };
      else op = { p: ["itinerary", "budget", "expenses", budget.expenses.length], li: expense };
      let who = " (payer unavailable)";
      try {
        who = isSharedTrip(trip) ? ` (${formatPayerSplit(expense, trip)})` : "";
      } catch {
        // An unreadable roster must not prevent confirmation.
      }
      const currencyLabel = inline(args.currency.toUpperCase());
      const linkLabel = args.place ? ` (linked to ${inline(args.place)})` : "";
      const text = `Added expense: ${currencyLabel} ${args.amount} for "${inline(args.description)}"${linkLabel} in "${inline(trip.title)}"${who}.`;
      await submit([op]);
      const saved = entry.snapshot.itinerary.budget?.expenses?.find((e) => e.id === expense.id);
      if (
        !saved ||
        !Object.entries(expense).every(([key, value]) => isDeepStrictEqual(saved[key], value))
      )
        throw new WanderlogError("Added expense could not be verified", "stale_target");
      return { content: [{ type: "text" as const, text }] };
    });
  } catch (err) {
    return budgetError(err);
  }
}

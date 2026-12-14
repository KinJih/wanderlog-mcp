// Adapted from ajivatthamaka/wanderlog-mcp commit ee69ae2 (MIT)
import { z } from "zod";
import type { AppContext } from "../context.js";
import type { Expense, TripPlan, ExpenseAmount } from "../types.js";
import {
  bounded,
  budgetError,
  budgetCurrency,
  budgetText,
  formatExpense,
  inline,
  payerId,
  tripMembers,
} from "./expenses-shared.js";

export const budgetSummaryInputSchema = {
  trip_key: z.string().min(1),
  currency: budgetCurrency
    .optional()
    .describe("Optional ISO 4217 target for a separate approximate total using Wanderlog rates."),
};
export const budgetSummaryDescription =
  "Read spending by currency, category, day and payer, with split balances after recorded payments. Only spending in the limit currency counts against the budget. Conversion is optional.";

function ledger() {
  return {
    total: 0,
    categories: new Map<string, number>(),
    days: new Map<string, number>(),
    payers: new Map<number | undefined, number>(),
    balances: new Map<number, number>(),
  };
}

function add<K>(map: Map<K, number>, key: K, value: number) {
  map.set(key, (map.get(key) ?? 0) + value);
}

function currencyOf(value?: ExpenseAmount) {
  if (value && Number.isFinite(value.amount) && /^[a-z]{3}$/i.test(value.currencyCode))
    return value.currencyCode.toUpperCase();
}

function money(code: string, n: number) {
  return `${code} ${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`;
}

function summarize(trip: TripPlan) {
  const groups = new Map<string, ReturnType<typeof ledger>>();
  const group = (code: string) => {
    if (!groups.has(code)) groups.set(code, ledger());
    return groups.get(code)!;
  };
  const invalid: Expense[] = [];
  let skipped = 0;
  const budget = trip.itinerary.budget;
  for (const e of budget?.expenses ?? []) {
    const code = currencyOf(e.amount);
    if (!code) {
      invalid.push(e);
      continue;
    }
    const g = group(code);
    const value = e.amount.amount;
    const payer = payerId(e);
    g.total += value;
    add(g.categories, e.category || "other", value);
    add(g.days, e.associatedDate || e.date || "undated", value);
    add(g.payers, payer, value);
    const users = e.splitWith?.users ?? [];
    if (e.splitWith && e.splitWith.type !== "individuals") {
      skipped++;
      continue;
    }
    if (!users.length) continue;
    if (
      payer === undefined ||
      users.some((u) => u.type !== "registered" || !Number.isSafeInteger(u.id))
    ) {
      skipped++;
      continue;
    }
    const ids = new Set(users.map((u) => u.id));
    add(g.balances, payer, value);
    for (const id of ids) add(g.balances, id, -value / ids.size);
  }
  for (const p of budget?.payments ?? []) {
    const code = currencyOf(p.amount);
    if (
      !code ||
      !p.amount ||
      p.fromUser?.type !== "registered" ||
      p.toUser?.type !== "registered"
    ) {
      skipped++;
      continue;
    }
    const { balances } = group(code);
    add(balances, p.fromUser.id, p.amount.amount);
    add(balances, p.toUser.id, -p.amount.amount);
  }
  return { groups, invalid, skipped };
}

function conversion(expenses: Expense[], target: string, rates: Record<string, number>) {
  const covered = (code: string) => Number.isFinite(rates[code]) && rates[code]! > 0;
  const missing = expenses.filter((e) => {
    const code = currencyOf(e.amount);
    return !code || !covered(code) || !covered(target);
  });
  if (missing.length)
    return [
      `No converted total in ${target}. Missing or invalid rates or amounts prevented conversion of these expenses:`,
      ...bounded(missing, (e) => formatExpense(e)),
    ];
  // Wanderlog quotes units per USD.
  const total = expenses.reduce((sum, e) => {
    const source = e.amount.currencyCode.toUpperCase();
    return sum + (e.amount.amount / rates[source]!) * rates[target]!;
  }, 0);
  return [
    `Converted to ${target} using Wanderlog's exchange rates from the trip page (approximate; rates are not ours)`,
    `Total: ${money(target, total)}`,
  ];
}

export async function budgetSummary(
  ctx: AppContext,
  args: { trip_key: string; currency?: string },
) {
  try {
    const trip = await ctx.tripCache.read(args.trip_key);
    const { groups, invalid, skipped } = summarize(trip);
    const budget = trip.itinerary.budget;
    const expenses = budget?.expenses ?? [];
    const names = tripMembers(trip);
    const member = (id?: number) =>
      id === undefined ? "Unknown payer" : (names.get(id) ?? `Member #${id}`);
    const lines = [`Budget for "${inline(trip.title)}" (${expenses.length} expenses)`];
    const limit = budget?.amount;
    const code = currencyOf(limit);
    if (limit && code && limit.amount > 0) {
      const left = limit.amount - (groups.get(code)?.total ?? 0);
      lines.push(
        `Limit: ${money(code, limit.amount)} (${code} spending only) — ${left >= 0 ? money(code, left) + " left" : "over by " + money(code, -left)}`,
      );
    } else lines.push("No budget limit set.");
    if (!expenses.length) lines.push("No expenses logged.");
    if (invalid.length)
      lines.push(
        "Excluded expenses with missing or invalid amounts or currencies:",
        ...bounded(invalid, (e) => formatExpense(e)),
      );
    if (skipped) lines.push(`Balances exclude ${skipped} unsupported splits or payments.`);
    if (args.currency && expenses.length) {
      const resources = await ctx.rest.getTripResources(args.trip_key).catch(() => undefined);
      lines.push(
        "",
        ...conversion(expenses, args.currency.toUpperCase(), resources?.currencyRatesUSD ?? {}),
      );
    }
    lines.push("", ...bounded([...groups], ([c, g]) => `Spent: ${money(c, g.total)}`, 20));
    const categories: string[] = [],
      days: string[] = [],
      payers: string[] = [],
      balances: string[] = [];
    for (const [c, g] of groups) {
      const section = <K>(
        rows: string[],
        label: string,
        values: Map<K, number>,
        name: (key: K) => string,
      ) => {
        for (const [key, n] of values) rows.push(`${label} ${name(key)}: ${money(c, n)}`);
      };
      section(categories, "Category", g.categories, (x) => inline(x));
      section(days, "Day", g.days, (x) => inline(x));
      section(payers, "Paid by", g.payers, member);
      for (const [id, value] of g.balances) {
        if (Math.abs(value) > 0.0000005)
          balances.push(
            `${member(id)} ${value < 0 ? "owes" : "is owed"} ${money(c, Math.abs(value))}`,
          );
      }
    }
    for (const rows of [balances, payers, categories, days]) {
      if (rows.length) lines.push("", ...bounded(rows, (x) => x));
    }
    const text = budgetText(lines.join("\n").trim());
    return { content: [{ type: "text" as const, text }] };
  } catch (err) {
    return budgetError(err);
  }
}

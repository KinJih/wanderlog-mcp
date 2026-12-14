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
  registered,
  splitIssue,
  tripMembers,
} from "./expenses-shared.js";

export const budgetSummaryInputSchema = {
  trip_key: z.string().min(1),
  currency: budgetCurrency
    .optional()
    .describe("Optional ISO 4217 target for a separate approximate total using Wanderlog rates."),
};
export const budgetSummaryDescription =
  "Read spending by currency, category, day and payer, with split balances after recorded payments. Only spending in the limit currency counts against the budget. Conversion is optional. Only registered contributors and editors are supported. Nonnumeric and nonfinite amounts are excluded with a warning. Refunds reduce spending totals. Settle-up uses only positive expenses and payments and is omitted for incomplete ledgers.";

function ledger() {
  return {
    total: 0,
    refunds: 0,
    issues: new Set<string>(),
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
  if (
    value &&
    Number.isFinite(value.amount) &&
    typeof value.currencyCode === "string" &&
    /^[a-z]{3}$/i.test(value.currencyCode)
  )
    return value.currencyCode.toUpperCase();
}

const digits = new Map<string, number>();

function fractionDigits(currency: string) {
  if (!digits.has(currency)) {
    const options = new Intl.NumberFormat(undefined, {
      style: "currency",
      currency,
    }).resolvedOptions();
    digits.set(currency, options.maximumFractionDigits ?? 2);
  }
  return digits.get(currency)!;
}

function minor(code: string, value: number) {
  return Math.sign(value) * Math.round(Math.abs(value) * 10 ** fractionDigits(code));
}

function money(code: string, units: number) {
  const decimals = fractionDigits(code);
  const amount = units / 10 ** decimals;
  return `${code} ${amount.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;
}

function summarize(trip: TripPlan) {
  const groups = new Map<string, ReturnType<typeof ledger>>();
  const group = (code: string) => {
    if (!groups.has(code)) groups.set(code, ledger());
    return groups.get(code)!;
  };
  const invalid: Expense[] = [];
  let invalidPayments = 0;
  // Reject nonfinite or nonnumeric amounts. Refunds reduce spending only.
  // Zero expenses and nonpositive payments never move balances.
  const budget = trip.itinerary.budget;
  for (const e of budget?.expenses ?? []) {
    const code = currencyOf(e.amount);
    if (!code) {
      invalid.push(e);
      continue;
    }
    const g = group(code);
    const value = minor(code, e.amount.amount);
    const payer = payerId(e);
    g.total += value;
    add(g.categories, e.category || "other", value);
    add(g.days, e.associatedDate || e.date || "undated", value);
    add(g.payers, payer, value);
    if (value < 0) g.refunds -= value;
    const issue = splitIssue(e.splitWith);
    if (issue) g.issues.add(issue);
    if (payer === undefined) g.issues.add("unsupported payer identity");
    const users = e.splitWith?.users;
    if (issue || payer === undefined || !users?.length || value <= 0) continue;

    // Allocate leftover minor units in ID order, independent of the stored user order.
    const ids = [...new Set(users.map((u) => u.id))].sort((a, b) => a - b);
    const share = Math.floor(value / ids.length);
    const remainder = value % ids.length;
    add(g.balances, payer, value);
    ids.forEach((id, i) => add(g.balances, id, -share - (i < remainder ? 1 : 0)));
  }
  for (const p of budget?.payments ?? []) {
    const code = currencyOf(p.amount);
    if (!code || !p.amount || p.amount.amount <= 0) {
      invalidPayments++;
      continue;
    }
    const g = group(code);
    if (!registered(p.fromUser) || !registered(p.toUser)) {
      g.issues.add("unsupported payment identity");
      continue;
    }
    const value = minor(code, p.amount.amount);
    add(g.balances, p.fromUser.id, value);
    add(g.balances, p.toUser.id, -value);
  }
  return { groups, invalid, invalidPayments };
}

function conversion(
  expenses: Expense[],
  groups: Map<string, ReturnType<typeof ledger>>,
  target: string,
  rates: Record<string, number>,
) {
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
  let total = 0;
  for (const [source, g] of groups) {
    if (g.total)
      total += (g.total / 10 ** fractionDigits(source) / rates[source]!) * rates[target]!;
  }
  return [
    `Converted to ${target} using Wanderlog's exchange rates from the trip page (approximate; rates are not ours)`,
    `Total: ${money(target, minor(target, total))}`,
  ];
}

export async function budgetSummary(
  ctx: AppContext,
  args: { trip_key: string; currency?: string },
) {
  try {
    const trip = await ctx.tripCache.read(args.trip_key);
    const { groups, invalid, invalidPayments } = summarize(trip);
    const budget = trip.itinerary.budget;
    const expenses = budget?.expenses ?? [];
    const names = tripMembers(trip);
    const member = (id?: number) =>
      id === undefined ? "Unknown payer" : (names.get(id) ?? `Member #${id}`);
    const lines = [`Budget for "${inline(trip.title)}" (${expenses.length} expenses)`];
    const limit = budget?.amount;
    const code = currencyOf(limit);
    if (limit && code && limit.amount > 0) {
      const amount = minor(code, limit.amount);
      const left = amount - (groups.get(code)?.total ?? 0);
      lines.push(
        `Limit: ${money(code, amount)} (${code} spending only) — ${left >= 0 ? money(code, left) + " left" : "over by " + money(code, -left)}`,
      );
    } else if (limit && !code) lines.push("Excluded budget limit with invalid amount or currency.");
    else lines.push("No budget limit set.");
    if (!expenses.length) lines.push("No expenses logged.");
    if (invalid.length)
      lines.push(
        "Excluded expenses with missing or invalid amounts or currencies:",
        ...bounded(invalid, (e) => formatExpense(e)),
      );
    if (invalidPayments)
      lines.push(
        `Excluded payments with invalid or nonpositive amounts or invalid currencies: ${invalidPayments}.`,
      );
    if (args.currency && expenses.length) {
      const resources = await ctx.rest.getTripResources(args.trip_key).catch(() => undefined);
      lines.push(
        "",
        ...conversion(
          expenses,
          groups,
          args.currency.toUpperCase(),
          resources?.currencyRatesUSD ?? {},
        ),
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
      if (g.refunds)
        lines.push(
          `Refunds: ${money(c, g.refunds)} (included in spending, excluded from settle-up).`,
        );
      if (g.issues.size) {
        lines.push(`${c} ledger is incomplete: ${[...g.issues].join(", ")}. Settle-up omitted.`);
        continue;
      }
      for (const [id, value] of g.balances) {
        if (value !== 0)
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

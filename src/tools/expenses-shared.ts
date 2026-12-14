// Adapted from shaikhspeare/wanderlog-mcp PR #96 (d8bc9c7, Lucas Klaassen, MIT)
import { z } from "zod";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { Expense, UserRef, TripPlan } from "../types.js";

/** A located expense: the live array index plus the expense object itself. */
export type ExpenseMatch = {
  index: number;
  expense: Expense;
};

/** Filters used to narrow expense matches. All are optional except via the caller. */
export type ExpenseFilters = {
  description?: string;
  date?: string;
  amount?: number;
  currency?: string;
};

/**
 * Reads `trip.itinerary.budget.expenses`, pairing each expense with its array
 * index so callers can build JSON0 list paths. Returns an empty array when the
 * trip has no budget yet.
 */
export function getExpenses(trip: TripPlan): ExpenseMatch[] {
  const expenses = trip.itinerary.budget?.expenses ?? [];
  return expenses.map((expense, index) => ({ index, expense }));
}

/**
 * Finds expenses matching a case-insensitive description substring, optionally
 * narrowed by exact date, amount, and (case-insensitive) currency filters used
 * to disambiguate duplicates. An empty/omitted description matches every
 * expense, so `list_expenses` can call with filters alone.
 */
export function findExpenseMatches(trip: TripPlan, filters: ExpenseFilters): ExpenseMatch[] {
  const description = filters.description?.toLowerCase();
  const currency = filters.currency?.toUpperCase();

  return getExpenses(trip).filter(({ expense }) => {
    if (description) {
      const desc = (expense.description ?? "").toLowerCase();
      if (!desc.includes(description)) return false;
    }
    if (filters.date && expense.date !== filters.date) return false;
    if (filters.amount !== undefined && expense.amount?.amount !== filters.amount) {
      return false;
    }
    if (currency && (expense.amount?.currencyCode ?? "").toUpperCase() !== currency) {
      return false;
    }
    return true;
  });
}

/**
 * Renders matched expenses as a numbered list for an ambiguity prompt, capped
 * at `limit` with a "(N more…)" suffix so a huge budget doesn't flood the LLM.
 */
export function formatCandidateList(matches: ExpenseMatch[], limit = 10, trip?: TripPlan): string {
  const lines = matches
    .slice(0, limit)
    .map((m, i) => `  ${i + 1}. ${formatExpense(m.expense, trip)}`)
    .join("\n");
  const suffix = matches.length > limit ? `\n  (${matches.length - limit} more…)` : "";
  return `${lines}${suffix}`;
}

/**
 * One-line human label, e.g. `USD 12.50 — Lunch at Ichiran Ramen (food, 2026-05-04)`.
 * On a shared trip, also says who paid and who it's split between.
 */
export function formatExpense(expense: Expense, trip?: TripPlan): string {
  const currency = inline(expense.amount?.currencyCode ?? "?");
  const amount = inline(String(expense.amount?.amount ?? "?"));
  const description = inline(expense.description ?? "") || "(no description)";
  const meta = [expense.category, expense.date]
    .filter(Boolean)
    .map((x) => inline(x!))
    .join(", ");
  const suffix = meta ? ` (${meta})` : "";
  const who = trip && isSharedTrip(trip) ? ` — ${formatPayerSplit(expense, trip)}` : "";
  return `${currency} ${amount} — ${description}${suffix}${who}`;
}

// ---------------------------------------------------------------------------
// Payer / split
// ---------------------------------------------------------------------------

export function inline(value: string, max = 60) {
  const text = String(value).replace(/\s+/gu, " ").trim();
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

/** Keep complete lines when large descriptions and long member lists coincide. */
export function budgetText(text: string) {
  if (text.length <= 8000) return text;
  const lines = text.split("\n");
  let size = 0;
  const count = lines.findIndex((line) => (size += line.length + 1) > 7950);
  return [...lines.slice(0, count), `(${lines.length - count} more lines omitted)`].join("\n");
}

export function bounded<T>(items: T[], render: (item: T) => string, limit = 10) {
  const lines = items.slice(0, limit).map(render);
  if (items.length > limit) lines.push(`(${items.length - limit} more omitted)`);
  return lines;
}

function members(trip: TripPlan) {
  return [...(trip.contributors ?? []), ...(trip.editors ?? [])].filter((m) =>
    Number.isSafeInteger(m.id),
  );
}

export function tripMembers(trip: TripPlan) {
  const names = new Map<number, string>();
  for (const m of members(trip)) {
    if (!names.has(m.id)) names.set(m.id, inline(m.name ?? "") || inline(m.username));
  }
  const seen = new Set<string>();
  const duplicate = new Set<string>();
  for (const name of names.values()) {
    if (seen.has(name)) duplicate.add(name);
    seen.add(name);
  }
  for (const m of members(trip)) {
    if (duplicate.has(names.get(m.id)!)) names.set(m.id, inline(m.username));
  }
  return names;
}

export function isSharedTrip(trip: TripPlan) {
  return tripMembers(trip).size > 1;
}

function memberError(trip: TripPlan, message: string): never {
  const candidates = new Map<number, string>();
  for (const m of members(trip))
    candidates.set(m.id, [inline(m.name ?? ""), inline(m.username)].filter(Boolean).join(" / "));
  throw new WanderlogValidationError(
    `${message} Members: ${bounded([...candidates.values()], (x) => x).join(", ") || "none listed"}.`,
  );
}

export function resolveMember(trip: TripPlan, ref: string) {
  const needle = ref.trim().toLowerCase();
  const hits = new Set<number>();
  for (const m of members(trip)) {
    const name = (m.name ?? "").trim().toLowerCase();
    if (needle && [name, name.split(/\s+/)[0], m.username.trim().toLowerCase()].includes(needle))
      hits.add(m.id);
  }
  if (hits.size === 1) return [...hits][0]!;
  return memberError(
    trip,
    hits.size
      ? `"${inline(ref)}" matches more than one trip member.`
      : `No trip member matches "${inline(ref)}".`,
  );
}

export function buildSplitWith(trip: TripPlan, refs: string[]) {
  const ids = new Set(refs.map((ref) => resolveMember(trip, ref)));
  return { type: "individuals", users: [...ids].map((id) => ({ type: "registered", id })) };
}

export function payerId(expense: Expense) {
  return (
    expense.paidByUserId ??
    (expense.paidByUser?.type === "registered" ? expense.paidByUser.id : undefined)
  );
}

export function splitNames(trip: TripPlan, users: UserRef[]) {
  const names = tripMembers(trip);
  return bounded(
    users,
    (u) => (u.type === "registered" && names.get(u.id)) || "unknown member",
    5,
  ).join(" + ");
}

export function formatPayerSplit(expense: Expense, trip: TripPlan) {
  const id = payerId(expense);
  const payer = `paid by ${(id !== undefined && tripMembers(trip).get(id)) || "unknown member"}`;
  const split = expense.splitWith;
  if (split && split.type !== "individuals") return `${payer}, split: ${inline(split.type)}`;
  return split?.users?.length
    ? `${payer}, split between ${splitNames(trip, split.users)}`
    : `${payer}, not split`;
}

export function formatPayments(trip: TripPlan) {
  const names = tripMembers(trip);
  const label = (u?: UserRef) => (u?.type === "registered" && names.get(u.id)) || "unknown member";
  return bounded(trip.itinerary.budget?.payments ?? [], (p) => {
    const when = p.paidAt ? ` on ${inline(p.paidAt.slice(0, 10))}` : "";
    return `${label(p.fromUser)} → ${label(p.toUser)} ${inline(p.amount?.currencyCode ?? "?")} ${p.amount?.amount ?? "?"}${when}`;
  });
}

// Adapted from ajivatthamaka/wanderlog-mcp commit ee69ae2 (MIT)
export const budgetCurrency = z
  .string()
  .regex(/^[A-Za-z]{3}$/)
  .refine(
    (code) => Intl.supportedValuesOf("currency").includes(code.toUpperCase()),
    "Expected an ISO 4217 currency code",
  );

export function emptyBudget() {
  return { expenses: [], payments: [], simplifyDebt: false };
}

export function budgetError(err: unknown) {
  const message =
    err instanceof WanderlogError ? err.toUserMessage() : "Unable to process this budget.";
  return { content: [{ type: "text" as const, text: inline(message, 1500) }], isError: true };
}

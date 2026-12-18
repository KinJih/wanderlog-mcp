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
  const amount = Number.isFinite(expense.amount?.amount) ? expense.amount.amount : "?";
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
  const text = String(value)
    .replace(/\s/gu, " ")
    .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, "")
    .replace(/ +/g, " ")
    .trim();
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

export function members(trip: TripPlan) {
  return [...(trip.contributors ?? []), ...(trip.editors ?? [])].filter(
    (m) =>
      Number.isSafeInteger(m?.id) &&
      typeof m.username === "string" &&
      inline(m.username) &&
      (m.name == null || typeof m.name === "string"),
  );
}

export function tripMembers(trip: TripPlan) {
  const names = new Map<number, string>();
  const roster = members(trip);
  for (const m of roster) {
    if (!names.has(m.id)) names.set(m.id, inline(m.name ?? "") || inline(m.username));
  }
  const seen = new Set<string>();
  const duplicate = new Set<string>();
  for (const name of names.values()) {
    if (seen.has(name.toLowerCase())) duplicate.add(name.toLowerCase());
    seen.add(name.toLowerCase());
  }
  for (const m of roster) {
    if (duplicate.has(names.get(m.id)!.toLowerCase())) names.set(m.id, inline(m.username));
  }
  return names;
}

export function isSharedTrip(trip: TripPlan) {
  return tripMembers(trip).size > 1;
}

export function resolveMember(trip: TripPlan, ref: string) {
  const normalize = (value: string) => inline(value, Infinity).toLowerCase();
  const needle = normalize(ref);
  const hits = new Set<number>();
  const exact = new Set<number>();
  const candidates = new Map<number, string>();
  for (const m of members(trip)) {
    const name = normalize(m.name ?? "");
    if (needle && (name === needle || normalize(m.username) === needle)) exact.add(m.id);
    if (exact.has(m.id) || (needle && name.split(" ")[0] === needle)) hits.add(m.id);
    candidates.set(m.id, [inline(m.name ?? ""), inline(m.username)].filter(Boolean).join(" / "));
  }
  if (hits.size === 1) return [...hits][0]!;
  const message = hits.size
    ? `"${inline(ref)}" matches more than one trip member.`
    : `No trip member matches "${inline(ref)}".`;
  const ordered = new Set([...exact, ...hits, ...candidates.keys()]);
  const labels = bounded([...ordered], (id) => candidates.get(id)!);
  throw new WanderlogValidationError(`${message} Members: ${labels.join(", ") || "none listed"}.`);
}

export function buildSplitWith(trip: TripPlan, refs: string[]) {
  const ids = new Set(refs.map((ref) => resolveMember(trip, ref)));
  return { type: "individuals", users: [...ids].map((id) => ({ type: "registered", id })) };
}

export function registered(user?: UserRef): user is UserRef {
  return user?.type === "registered" && Number.isSafeInteger(user.id);
}

export function splitIssue(split: Expense["splitWith"]) {
  if (split === undefined) return;
  if (split?.type !== "individuals" || !Array.isArray(split.users))
    return "unsupported split settings";
  if (!split.users.every(registered)) return "unsupported split identity";
}

export function payerId({ paidByUserId: id, paidByUser: user }: Expense) {
  if (user !== undefined && !registered(user)) return;
  if (id === undefined) return user?.id;
  if (Number.isSafeInteger(id) && (!user || user.id === id)) return id;
}

export function splitNames(trip: TripPlan, users: UserRef[]) {
  const names = tripMembers(trip);
  return bounded(users, (u) => (registered(u) && names.get(u.id)) || "unknown member", 5).join(
    " + ",
  );
}

export function formatPayerSplit(expense: Expense, trip: TripPlan) {
  const id = payerId(expense);
  const payer = `paid by ${(id !== undefined && tripMembers(trip).get(id)) || "unknown member"}`;
  const split = expense.splitWith;
  if (split && splitIssue(split)) return `${payer}, split: ${inline(split.type)}`;
  return split?.users?.length
    ? `${payer}, split between ${splitNames(trip, split.users)}`
    : `${payer}, not split`;
}

export function formatPayments(trip: TripPlan) {
  const names = tripMembers(trip);
  const label = (u?: UserRef) => (registered(u) && names.get(u.id)) || "unknown member";
  return bounded(trip.itinerary.budget?.payments ?? [], (p) => {
    const amount = p.amount?.amount;
    const when = typeof p.paidAt === "string" ? ` on ${inline(p.paidAt)}` : "";
    return `${label(p.fromUser)} → ${label(p.toUser)} ${inline(p.amount?.currencyCode ?? "?")} ${Number.isFinite(amount) ? amount : "invalid amount"}${when}`;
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

const digits = new Map<string, number>();

export function fractionDigits(currency: string) {
  if (!digits.has(currency)) {
    const options = new Intl.NumberFormat(undefined, {
      style: "currency",
      currency,
    }).resolvedOptions();
    digits.set(currency, options.maximumFractionDigits ?? 2);
  }
  return digits.get(currency)!;
}

export function minor(code: string, value: number) {
  return Math.sign(value) * Math.round(Math.abs(value) * 10 ** fractionDigits(code));
}

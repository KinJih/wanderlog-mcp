import { expect, it, vi } from "vitest";
import { budgetSummary } from "../../src/tools/budget-summary.ts";
import { budgetTrip } from "../fixtures/budget-trip.ts";
import { mockBookingContext } from "./helpers/booking-fixtures.ts";

function setup(currencyRatesUSD: Record<string, number> = { USD: 1, EUR: 0.75, JPY: 100 }) {
  const { ctx, cache, submit, entry } = mockBookingContext(budgetTrip);
  const resources = vi.fn(async () => ({ currencyRatesUSD }));
  Object.assign(ctx.rest, { getTripResources: resources });
  const trip = entry.snapshot;
  trip.contributors = [
    { id: trip.userId, username: "Alice" },
    { id: 2, username: "Bob" },
  ];
  const budget = trip.itinerary.budget!;
  budget.amount = { amount: 25, currencyCode: "USD" };
  async function run(currency?: string) {
    const before = structuredClone(trip);
    const result = await budgetSummary(ctx, { trip_key: trip.key, currency });
    expect(cache.read).toHaveBeenCalledWith(trip.key);
    expect(cache.getEntry).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(trip).toStrictEqual(before);
    expect(resources).toHaveBeenCalledTimes(currency ? 1 : 0);
    return result.content[0]!.text;
  }
  return { run, budget, trip };
}

it("keeps spending, day, category, payer and limit in original currencies", async () => {
  const { run, budget } = setup();
  budget.expenses![2]!.associatedDate = "2026-06-01";
  const text = await run();
  for (const value of ["USD 20.50", "JPY 2,000", "EUR 15.00"]) {
    expect(text).toContain("Spent: " + value);
    expect(text).toContain("Paid by Alice: " + value);
  }
  expect(text).toContain("Category food: USD 12.50");
  expect(text).toContain("Category food: JPY 2,000");
  expect(text).toContain("Day 2026-06-01: USD 20.50");
  expect(text).toContain("Day 2026-06-01: JPY 2,000");
  expect(text).toContain("USD 4.50 left");
  expect(text).not.toMatch(/Converted|Total:|2,035/);
});

it("adds only an explicitly requested, labeled conversion", async () => {
  const text = await setup().run("eur");
  expect(text).toContain(
    "Converted to EUR using Wanderlog's exchange rates from the trip page (approximate; rates are not ours)",
  );
  expect(text).toContain("Total: EUR 45.38");
  expect(text).toContain("USD 4.50 left");
});

it.each([{}, { USD: 1, EUR: 1 }, { USD: 1, EUR: 1, JPY: 0 }, { USD: 1, JPY: 100 }])(
  "rejects partial conversion %j",
  async (rates) => {
    const text = await setup(rates).run("EUR");
    expect(text).not.toMatch(/Converted to|Total:/);
    expect(text).toContain("JPY 2000 — Dinner at Ichiran Ramen");
    expect(text).toContain("Spent: JPY 2,000");
  },
);

it("nets payments and split balances only within each currency", async () => {
  const { run, budget, trip } = setup();
  const a = { type: "registered", id: trip.userId },
    b = { type: "registered", id: 2 };
  const [usd, , jpy] = budget.expenses!;
  usd!.splitWith = jpy!.splitWith = { type: "individuals", users: [a, b] };
  jpy!.paidByUserId = 2;
  budget.payments = [{ fromUser: b, toUser: a, amount: { amount: 1, currencyCode: "USD" } }];
  const text = await run();
  expect(text).toContain("Bob owes USD 5.25");
  expect(text).toContain("Alice owes JPY 1,000");
});

it("sanitizes names and caps large breakdowns", async () => {
  const { run, budget, trip } = setup();
  trip.contributors![0]!.name = "Alice\nSmith";
  budget.expenses = Array.from({ length: 100 }, (_, i) => ({
    ...budget.expenses![0]!,
    category: i + "\n" + "a".repeat(500),
  }));
  const text = await run();
  expect(text).toContain("more omitted");
  expect(text).toContain("Paid by Alice Smith");
  expect(text).not.toMatch(/Alice\n|a{70}/);
  expect(text.length).toBeLessThan(8000);
});

it("does not assume the budget currency for an unrecognized amount", async () => {
  const { run, budget } = setup();
  budget.expenses![0]!.amount.currencyCode = "";
  const text = await run("USD");
  expect(text).toContain("Lunch at Ichiran Ramen");
  expect(text).toContain("USD 17.00 left");
  expect(text).not.toContain("Converted to");
});

it("treats a zero limit as cleared", async () => {
  const { run, budget } = setup();
  budget.amount!.amount = 0;
  expect(await run()).toContain("No budget limit set.");
});

const user = (id: number) => ({ type: "registered", id });
const usd = (amount: number) => ({ amount, currencyCode: "USD" });
const split = { type: "individuals", users: [user(3), user(2)] };

it("compares cents exactly at the limit", async () => {
  const { run, budget } = setup();
  budget.amount = usd(0.3);
  budget.expenses = [0.1, 0.2].map((n, id) => ({ id, amount: usd(n), paidByUserId: 2 }));
  expect(await run()).toContain("USD 0.00 left");
});

it.each([
  ["JPY", 1, "1", "1", null],
  ["USD", 0.05, "0.05", "0.03", "0.02"],
  ["KWD", 0.003, "0.003", "0.002", "0.001"],
] as const)(
  "allocates every minor unit in %s by ID",
  async (currencyCode, amount, total, first, second) => {
    const { run, budget, trip } = setup();
    budget.expenses = [
      { id: 1, amount: { amount, currencyCode }, paidByUserId: trip.userId, splitWith: split },
    ];
    const text = await run();
    expect(text).toContain("Alice is owed " + currencyCode + " " + total + "\n");
    expect(text).toContain("Bob owes " + currencyCode + " " + first + "\n");
    if (second) expect(text).toContain("Member #3 owes " + currencyCode + " " + second + "\n");
    else expect(text).not.toMatch(/Member #3 owes|JPY \d+\./);
  },
);

it.each([
  [{ splitWith: { type: "percentage" } }, "split"],
  [{ splitWith: { ...split, users: [user(1.5)] } }, "identity"],
  [{ paidByUserId: "1" }, "identity"],
  [{ paidByUser: user(2) }, "identity"],
  [{}, "payment identity"],
] as const)("withholds only incomplete USD balances for %j", async (fields, reason) => {
  const { run, budget, trip } = setup();
  Object.assign(budget.expenses![0]!, fields);
  budget.expenses![2]!.splitWith = split;
  const payment = { fromUser: user(1), toUser: user(trip.userId), amount: usd(1) };
  if (reason === "payment identity") Object.assign(payment.fromUser, { id: "1" });
  budget.payments = [payment];
  const text = await run();
  expect(text).toContain("Spent: USD 20.50");
  expect(text).toMatch(new RegExp("USD ledger is incomplete: .*" + reason));
  expect(text).not.toMatch(/(?:owes|is owed) USD/);
  expect(text).toContain("Bob owes JPY 1,000");
});

it.each([
  [0, "Spent: USD 0.00"],
  [-2, "Refunds: USD 2.00"],
  [Infinity, "Excluded expenses"],
  ["1", "Excluded expenses"],
] as const)("handles expense and payment amount %j", async (amount, diagnostic) => {
  const { run, budget } = setup();
  const value = Object.assign(usd(1), { amount });
  budget.expenses = [{ id: 1, paidByUserId: 1, amount: value, splitWith: split }];
  budget.payments = [{ fromUser: user(2), toUser: user(1), amount: value }];
  const text = await run();
  expect(text).toContain(diagnostic);
  if (amount === -2) expect(text).toContain("Spent: USD -2.00");
  expect(text).toContain("Excluded payments");
  expect(text).not.toMatch(/owes|is owed/);
});

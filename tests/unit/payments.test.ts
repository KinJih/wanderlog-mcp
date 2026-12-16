import { expect, it } from "vitest";
import { addPayment, removePayment, setSimplifyDebt } from "../../src/tools/payments.ts";
import { budgetSummary } from "../../src/tools/budget-summary.ts";
import { listExpenses } from "../../src/tools/list-expenses.ts";
import { budgetTrip } from "../fixtures/budget-trip.ts";
import { mockBookingContext } from "./helpers/booking-fixtures.ts";

const trip_key = budgetTrip.key;
const args = { trip_key, from: "Bob", to: "Alice", amount: 1, currency: "usd" };
function setup() {
  const mock = mockBookingContext(budgetTrip);
  const t = mock.entry.snapshot;
  t.contributors = [
    { id: t.userId, username: "Alice" },
    { id: 2, username: "Bob" },
  ];
  const [usd, , jpy] = t.itinerary.budget!.expenses!;
  usd!.splitWith = jpy!.splitWith = {
    type: "individuals",
    users: t.contributors.map(({ id }) => ({ type: "registered", id })),
  };
  return mock;
}

it("nets and reverses payments independently across currencies", async () => {
  const { ctx } = setup();
  const summary = async () => (await budgetSummary(ctx, { trip_key })).content[0]!.text;
  const original = await summary();
  expect(original).toContain("Bob owes USD 6.25");
  expect(original).toContain("Bob owes JPY 1,000");
  const yen = { ...args, currency: "JPY", amount: 250 };
  for (const a of [args, yen]) expect(await addPayment(ctx, a)).not.toHaveProperty("isError");
  expect(await summary()).toContain("Bob owes USD 5.25");
  expect(await summary()).toContain("Bob owes JPY 750");
  await removePayment(ctx, args);
  expect(await summary()).toContain("Bob owes USD 6.25");
  expect(await summary()).toContain("Bob owes JPY 750");
  await removePayment(ctx, yen);
  expect(await summary()).toEqual(original);
});

it("requires confirmation for repeats and a unique timestamp for removal", async () => {
  const { ctx, entry, submit } = setup();
  await addPayment(ctx, args);
  const original = entry.snapshot.itinerary.budget!.payments![0]!;
  original.paidAt = "2025-01-01T01:02:03.000Z";
  original.extra = { keep: true };
  expect(await addPayment(ctx, args)).toMatchObject({ isError: true });
  await addPayment(ctx, { ...args, allow_duplicate: true });
  expect(await removePayment(ctx, args)).toMatchObject({ isError: true });
  expect(submit).toHaveBeenCalledTimes(2);
  const paid_at = entry.snapshot.itinerary.budget!.payments![1]!.paidAt!;
  expect((await listExpenses(ctx, { trip_key })).content[0]!.text).toContain(paid_at);
  await removePayment(ctx, { ...args, paid_at });
  expect(entry.snapshot.itinerary.budget!.payments).toEqual([original]);
});
it.each([
  { from: "Alice" },
  { to: "unknown" },
  { amount: 0 },
  { amount: -1 },
  { amount: 0.001 },
  { currency: "JPY", amount: 1.2 },
  { currency: "ZZZ" },
])("rejects invalid payment %j", async (change) => {
  const { ctx, submit } = setup();
  expect(await addPayment(ctx, { ...args, ...change })).toMatchObject({ isError: true });
  expect(submit).not.toHaveBeenCalled();
});
it("never deletes a reversed payment", async () => {
  const { ctx, submit } = setup();
  await addPayment(ctx, args);
  expect(await removePayment(ctx, { ...args, from: "Alice", to: "Bob" })).toMatchObject({
    isError: true,
  });
  expect(submit).toHaveBeenCalledTimes(1);
});
it("creates missing budgets and preserves payments when switching simplification", async () => {
  const { ctx, entry, submit } = setup();
  delete entry.snapshot.itinerary.budget;
  await addPayment(ctx, args);
  const before = structuredClone(entry.snapshot.itinerary.budget);
  for (const enabled of [true, true, false])
    expect(await setSimplifyDebt(ctx, { trip_key, enabled })).not.toHaveProperty("isError");
  expect(entry.snapshot.itinerary.budget).toEqual(before);
  expect(submit).toHaveBeenCalledTimes(3);
});
it("reports a missing payment after a concurrent refresh", async () => {
  const { ctx, refreshAfterSubmit } = setup();
  refreshAfterSubmit((t) => {
    t.itinerary.budget!.payments = [];
  });
  expect(await addPayment(ctx, args)).toMatchObject({ isError: true });
});

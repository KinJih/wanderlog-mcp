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

function payment(amount: number, index = 0) {
  return {
    fromUser: { type: "registered", id: 2 },
    toUser: { type: "registered", id: budgetTrip.userId },
    amount: { amount, currencyCode: "USD" },
    paidAt: new Date(Date.UTC(2026, 5, 1, 0, index)).toISOString(),
  };
}
it("matches stored floating point noise at currency precision without changing the delete payload", async () => {
  const { ctx, entry, submit } = setup();
  const p = payment(0.1 + 0.2);
  entry.snapshot.itinerary.budget!.payments = [p];
  const request = { ...args, amount: 0.3 };
  expect(await addPayment(ctx, request)).toMatchObject({ isError: true });
  expect(await removePayment(ctx, request)).not.toHaveProperty("isError");
  expect(submit).toHaveBeenCalledExactlyOnceWith([
    { p: ["itinerary", "budget", "payments", 0], ld: p },
  ]);
});
it("refuses to delete a materially different stored amount even when rounded units match", async () => {
  const { ctx, entry, submit } = setup();
  entry.snapshot.itinerary.budget!.payments = [payment(1.004)];
  expect(await removePayment(ctx, args)).toMatchObject({ isError: true });
  expect(submit).not.toHaveBeenCalled();
});
it("lists matching timestamps even beyond the first ten unrelated payments", async () => {
  const { ctx, entry, submit } = setup();
  const first = payment(1, 10),
    second = payment(1, 11);
  entry.snapshot.itinerary.budget!.payments = [
    ...Array.from({ length: 10 }, (_, i) => payment(2, i)),
    first,
    second,
  ];
  const result = await removePayment(ctx, args);
  expect(result).toMatchObject({ isError: true });
  expect(result.content[0]!.text).toContain(first.paidAt);
  expect(result.content[0]!.text).toContain(second.paidAt);
  expect(result.content[0]!.text).not.toContain(payment(2).paidAt);
  expect(submit).not.toHaveBeenCalled();
  await removePayment(ctx, { ...args, paid_at: second.paidAt });
  expect(entry.snapshot.itinerary.budget!.payments!.at(-1)).toEqual(first);
});
it("pages through repeated matches without deleting even if only one remains", async () => {
  const { ctx, entry, submit } = setup();
  entry.snapshot.itinerary.budget!.payments = Array.from({ length: 11 }, (_, i) => payment(1, i));
  const result = await removePayment(ctx, args);
  expect(result.content[0]!.text).toContain("candidate_page");
  const preview = await removePayment(ctx, { ...args, candidate_page: 2 });
  expect(preview.content[0]!.text).toContain(payment(1, 10).paidAt);
  entry.snapshot.itinerary.budget!.payments = [payment(1)];
  await removePayment(ctx, { ...args, candidate_page: 1 });
  expect(submit).not.toHaveBeenCalled();
});
it("never selects a payment by a non-unique timestamp", async () => {
  const { ctx, entry, submit } = setup();
  entry.snapshot.itinerary.budget!.payments = [payment(1), payment(1)];
  expect(await removePayment(ctx, { ...args, paid_at: payment(1).paidAt })).toMatchObject({
    isError: true,
  });
  expect(submit).not.toHaveBeenCalled();
});
it.each([
  { name: "add", tool: addPayment },
  { name: "remove", tool: removePayment },
])("verifies $name despite a concurrent unrelated payment", async ({ tool }) => {
  const { ctx, entry, refreshAfterSubmit, cache } = setup();
  entry.snapshot.itinerary.budget!.payments = tool === removePayment ? [payment(1)] : [];
  refreshAfterSubmit((t) => {
    t.itinerary.budget!.payments!.unshift(payment(99));
  });
  expect(await tool(ctx, args)).not.toHaveProperty("isError");
  const saved = await cache.get(trip_key);
  expect(saved.itinerary.budget!.payments!.map((p) => p.amount!.amount)).toEqual(
    tool === addPayment ? [99, 1] : [99],
  );
});
it("does not confirm a removal when the target remains with changed metadata", async () => {
  const { ctx, entry, refreshAfterSubmit } = setup();
  entry.snapshot.itinerary.budget!.payments = [payment(1)];
  refreshAfterSubmit((t) => {
    t.itinerary.budget!.payments = [{ ...payment(1), extra: true }];
  });
  expect(await removePayment(ctx, args)).toMatchObject({ isError: true });
});

it("stores the canonical amount after a floating point calculation", async () => {
  const { ctx, entry } = setup();
  expect(await addPayment(ctx, { ...args, amount: 0.1 + 0.2 })).not.toHaveProperty("isError");
  expect(entry.snapshot.itinerary.budget!.payments![0]!.amount?.amount).toBe(0.3);
});
it("does not accept a different timestamp as confirmation after a refresh", async () => {
  const { ctx, refreshAfterSubmit } = setup();
  refreshAfterSubmit((t) => {
    t.itinerary.budget!.payments![0]!.paidAt = "2000-01-01T00:00:00.000Z";
  });
  expect(await addPayment(ctx, args)).toMatchObject({ isError: true });
});
it("rejects invalid preview pages without submitting a removal", async () => {
  const { ctx, entry, submit } = setup();
  entry.snapshot.itinerary.budget!.payments = [payment(1)];
  for (const candidate_page of [0, -1, 1.5, 2]) {
    expect(await removePayment(ctx, { ...args, candidate_page })).toMatchObject({ isError: true });
  }
  expect(submit).not.toHaveBeenCalled();
});

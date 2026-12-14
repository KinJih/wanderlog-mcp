// Adapted from shaikhspeare/wanderlog-mcp PR #96 (d8bc9c7, Lucas Klaassen, MIT)
import { expect, it, vi } from "vitest";
import { addExpense } from "../../src/tools/add-expense.ts";
import { editExpense } from "../../src/tools/edit-expense.ts";
import { listExpenses } from "../../src/tools/list-expenses.ts";
import { budgetTrip } from "../fixtures/budget-trip.ts";
import { mockBookingContext } from "./helpers/booking-fixtures.ts";

const trip_key = budgetTrip.key;
const add = { trip_key, amount: 10, currency: "USD", category: "food", description: "Tea" };
const edit = { trip_key, description: "Subway" };
const alice = { id: 1, username: "alice1", name: "Alice Lee" };
const bob = { id: 2, username: "bob2", name: "Bob Jones" };
const registered = (id: number) => ({ type: "registered", id });
function setup() {
  const mock = mockBookingContext({
    ...budgetTrip,
    contributors: [alice],
    editors: [alice, bob, { id: 3, name: "Bob Smith", username: "bob3" }],
  });
  const restCall = vi.fn();
  mock.ctx.rest = new Proxy(mock.ctx.rest, { get: () => restCall });
  return { ...mock, restCall };
}

it.each([
  { paid_by: "Missing" },
  { paid_by: "Bob" },
  { paid_by: " " },
  { split_with: ["alice", "Missing"] },
  { split_with: [""] },
  { split_with: ["Bob"] },
])("refuses invalid members %j before submit", async (input) => {
  const { ctx, submit, restCall } = setup();
  const result = await addExpense(ctx, { ...add, ...input });
  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toMatch(/Bob Jones.*bob2.*bob3/);
  expect(submit).not.toHaveBeenCalled();
  expect(restCall).not.toHaveBeenCalled();
});

it("creates a budget and resolves registered members once per ID", async () => {
  const { ctx, entry, submit, restCall } = setup();
  delete entry.snapshot.itinerary.budget;
  const result = await addExpense(ctx, {
    ...add,
    paid_by: "BOB2",
    split_with: ["Alice", "alice1", "Bob Jones"],
  });
  expect(result.content[0]!.text).toContain(
    "paid by Bob Jones, split between Alice Lee + Bob Jones",
  );
  expect(entry.snapshot.itinerary.budget).toEqual({
    payments: [],
    simplifyDebt: false,
    expenses: [
      expect.objectContaining({
        paidByUserId: 2,
        paidByUser: registered(2),
        splitWith: { type: "individuals", users: [registered(1), registered(2)] },
      }),
    ],
  });
  expect(submit).toHaveBeenCalledExactlyOnceWith([
    expect.objectContaining({ p: ["itinerary", "budget"] }),
  ]);
  expect(restCall).not.toHaveBeenCalled();
});

it("edits, skips reordered splits, rejects partial changes and clears splits", async () => {
  const { ctx, entry, submit, restCall } = setup();
  const args = { ...edit, new_paid_by: "Alice", new_split_with: ["bob2", "Alice"] };
  await editExpense(ctx, args);
  expect(submit.mock.calls[0]![0].map((op) => op.p)).toEqual(
    ["paidByUserId", "paidByUser", "splitWith"].map((field) => [
      "itinerary",
      "budget",
      "expenses",
      1,
      field,
    ]),
  );
  expect(
    (await editExpense(ctx, { ...args, new_split_with: ["Alice", "bob2"] })).content[0]!.text,
  ).toContain("No changes");
  expect(
    (await editExpense(ctx, { ...args, new_paid_by: "bob2", new_split_with: ["missing"] })).isError,
  ).toBe(true);
  expect(submit).toHaveBeenCalledTimes(1);
  entry.snapshot.itinerary.budget!.payments = [
    { fromUser: registered(2), toUser: registered(1), amount: { amount: 4, currencyCode: "USD" } },
  ];
  const list = (await listExpenses(ctx, { trip_key })).content[0]!.text;
  expect(list).toContain("paid by Alice Lee, split between Bob Jones + Alice Lee");
  expect(list).toContain("Bob Jones → Alice Lee USD 4");
  expect((await listExpenses(ctx, edit)).content[0]!.text).not.toContain("Settle-up");
  await editExpense(ctx, { ...edit, new_split_with: [] });
  expect(entry.snapshot.itinerary.budget!.expenses![1]!.splitWith).toEqual({
    type: "individuals",
    users: [],
  });
  expect(restCall).not.toHaveBeenCalled();
});

it.each(["add", "edit"])("verifies %s against refreshed snapshot", async (mode) => {
  const { ctx, refreshAfterSubmit } = setup();
  refreshAfterSubmit((t) => {
    t.itinerary.budget!.expenses = [];
  });
  const result =
    mode === "add"
      ? await addExpense(ctx, add)
      : await editExpense(ctx, { ...edit, new_paid_by: "Alice" });
  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toContain("could not be verified");
});

it("defaults to a solo member and bounds the list", async () => {
  const { ctx, entry } = setup();
  entry.snapshot.editors = [];
  const result = await addExpense(ctx, { ...add, description: "Tea\n" + "x".repeat(500) });
  expect(result.content[0]!.text).not.toMatch(/paid by|\n|x{70}/);
  const e = entry.snapshot.itinerary.budget!.expenses!.at(-1)!;
  expect(e).toMatchObject({ paidByUserId: 1, splitWith: { users: [] } });
  entry.snapshot.itinerary.budget!.expenses = Array(100).fill(e);
  const list = (await listExpenses(ctx, { trip_key })).content[0]!.text;
  expect(list).toContain("85 more");
  expect(list).not.toMatch(/paid by|Tea\n|x{70}/);
});

it("refuses an explicit split without a member list", async () => {
  const { ctx, submit } = mockBookingContext(budgetTrip);
  const result = await addExpense(ctx, { ...add, split_with: ["Alice"] });
  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toContain("none listed");
  expect(submit).not.toHaveBeenCalled();
});

it("defaults to the logged-in user even when absent from the trip members", async () => {
  const { ctx, entry, submit } = setup();
  ctx.userId = 9;
  const result = await addExpense(ctx, add);
  expect(result.isError).toBeFalsy();
  expect(submit).toHaveBeenCalledTimes(1);
  expect(entry.snapshot.itinerary.budget!.expenses!.at(-1)).toMatchObject({
    paidByUserId: 9,
    paidByUser: registered(9),
  });
});

it.each([
  [{ type: "percentage" }, []],
  [{ type: "amount" }, ["Alice"]],
  [{ type: "individuals", users: [{ type: "guest", id: 1 }] }, []],
  [{ type: "individuals", users: [registered(1.5)] }, ["Alice"]],
  [{ type: "individuals" }, []],
] as const)("protects existing split %j", async (splitWith, refs) => {
  const { ctx, entry, submit } = setup();
  Object.assign(entry.snapshot.itinerary.budget!.expenses![1]!, { splitWith });
  const result = await editExpense(ctx, { ...edit, new_amount: 42, new_split_with: [...refs] });
  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toMatch(/Wanderlog.*split settings.*app/);
  expect(submit).not.toHaveBeenCalled();
});

it("skips malformed members and confirms the verified write", async () => {
  const { ctx, entry, submit } = setup();
  Object.assign(entry.snapshot, {
    contributors: [null, { id: 4, name: "Bob Jones" }, { username: "bob2" }],
    editors: [alice, { ...bob, name: "Bob   Jones" }],
  });
  const result = await addExpense(ctx, { ...add, paid_by: " BOB \t jones " });
  expect(submit).toHaveBeenCalledTimes(1);
  expect(result.isError).toBeFalsy();
  expect(result.content[0]!.text).toContain("paid by Bob Jones");
});

it("prioritizes exact matches and bounds sanitized payment-only output", async () => {
  const { ctx, entry } = setup();
  const trip = entry.snapshot;
  trip.editors!.push({ id: 4, name: "Bob", username: "exact" });
  const result = await addExpense(ctx, { ...add, paid_by: "bob" });
  expect(result.content[0]!.text).toMatch(/Members: Bob \/ exact, Bob Jones/);
  trip.title = "A\u0001\u0080\u202e\u2066B";
  trip.itinerary.budget = {
    expenses: [],
    payments: Array(10).fill({ amount: { amount: "x".repeat(900), currencyCode: "USD" } }),
  };
  const text = (await listExpenses(ctx, { trip_key })).content[0]!.text;
  expect(text).toContain('No expenses logged in "AB"');
  expect(text).toContain("USD invalid amount");
  expect(text.length).toBeLessThanOrEqual(8000);
});

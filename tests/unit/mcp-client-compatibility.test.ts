import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import { buildServer } from "../../src/server.ts";
import { buildLargeTrip } from "../fixtures/large-trip.ts";

describe("v0.9.0 MCP client calls", () => {
  let context: AppContext;
  let client: Client;
  let server: ReturnType<typeof buildServer>;
  let entry: { snapshot: ReturnType<typeof buildLargeTrip>; version: number; geos: [] };
  const getUser = vi.fn(async () => {
    throw new Error("Tests do not authenticate");
  });
  const submit = vi.fn(async (_ops: Json0Op[]) => {
    socket.version += 1;
  });
  const socket = { isSubscribed: true, version: 1, submit };
  const getEntry = vi.fn(async () => entry);

  beforeEach(async () => {
    getUser.mockClear();
    getEntry.mockClear();
    submit.mockClear();
    socket.version = 1;
    entry = { snapshot: buildLargeTrip(4, 2), version: 1, geos: [] };
    context = {
      authenticated: true,
      rest: { getUser },
      pool: { get: () => socket },
      tripCache: {
        read: async () => entry.snapshot,
        getEntry,
        applyLocalOp: (_key: string, ops: Json0Op[], version: number) => {
          entry.snapshot = applyOp(entry.snapshot, ops);
          entry.version = version;
        },
      },
    } as unknown as AppContext;
    server = buildServer(context);
    client = new Client({ name: "mcp-v0.9.0-client", version: "0.9.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
  });

  function callTool(name: string, args: Record<string, unknown>) {
    return client.callTool({ name, arguments: { trip_key: entry.snapshot.key, ...args } });
  }

  it("edits a flight by its current code and route without requiring a preview flag", async () => {
    const result = await callTool("wanderlog_edit_flight", {
      flight: "NH890 SYD-HND",
      new_flight: "NH891",
      arrive_time: "05:30",
    });
    expect(result.isError).toBeUndefined();
    expect(submit).toHaveBeenCalledOnce();
    expect(
      entry.snapshot.itinerary.sections.find(({ type }) => type === "flights")?.blocks,
    ).toEqual([
      expect.objectContaining({
        id: 900,
        flightInfo: { airline: { iata: "NH", name: "All Nippon Airways" }, number: 891 },
        arrive: expect.objectContaining({
          time: "05:30",
          airport: expect.objectContaining({ iata: "HND" }),
        }),
        confirmationNumber: "ABC123",
      }),
    ]);
  });

  it.each(["Hotel Tokyo", "#1", "id:500"])("updates a hotel selected by %s", async (hotel) => {
    const result = await callTool("wanderlog_update_hotel", {
      hotel,
      check_in: "2025-11-01",
      check_out: "2025-11-02",
    });
    expect(result).toMatchObject({
      content: [{ type: "text", text: "Updated hotel Hotel Tokyo." }],
    });
    expect(result.isError).toBeUndefined();
    expect(submit).toHaveBeenCalledOnce();
    expect(entry.snapshot.itinerary.sections.find(({ type }) => type === "hotels")?.blocks).toEqual(
      [
        expect.objectContaining({
          id: 500,
          hotel: expect.objectContaining({ checkIn: "2025-11-01", checkOut: "2025-11-02" }),
        }),
        expect.objectContaining({ id: 501 }),
      ],
    );
    expect(
      entry.snapshot.itinerary.sections.find(({ type }) => type === "hotels")?.blocks[1],
    ).not.toHaveProperty("hotel");
  });

  it("copies the source day to the target day in the requested direction", async () => {
    const source = entry.snapshot.itinerary.sections.find(({ date }) => date === "2025-11-01")!;
    const target = entry.snapshot.itinerary.sections.find(({ date }) => date === "2025-11-02")!;
    const result = await callTool("wanderlog_copy_day", {
      source_day: "Nov 1",
      target_day: "2025-11-02",
    });
    expect(result.isError).toBeUndefined();
    expect(submit).toHaveBeenCalledOnce();
    const sections = entry.snapshot.itinerary.sections;
    expect(sections.find(({ id }) => id === source.id)).toEqual(source);
    const targetBlocks = sections.find(({ id }) => id === target.id)!.blocks;
    expect(targetBlocks.slice(0, target.blocks.length)).toEqual(target.blocks);
    const copies = targetBlocks.slice(target.blocks.length);
    const withoutId = ({ id: _id, ...block }: (typeof copies)[number]) => block;
    expect(copies.map(withoutId)).toEqual(source.blocks.map(withoutId));
    const originalIds = [...source.blocks, ...target.blocks].map(({ id }) => id);
    expect(copies.every(({ id }) => !originalIds.includes(id))).toBe(true);
  });

  it("preserves the effect of optional day and ignores unknown get_trip fields", async () => {
    const whole = await callTool("wanderlog_get_trip", {});
    const day = await callTool("wanderlog_get_trip", { day: "day 2" });
    expect(whole).toMatchObject({
      content: [{ type: "text", text: expect.stringContaining("District 1") }],
    });
    expect(day).toMatchObject({
      content: [{ type: "text", text: expect.not.stringContaining("District 1") }],
    });
    expect(await callTool("wanderlog_get_trip", { target_day: "day 2" })).toEqual(whole);
    expect(await callTool("wanderlog_get_trip", { day: "day 2", target_day: "day 1" })).toEqual(
      day,
    );
    expect(submit).not.toHaveBeenCalled();
  });

  it.each([
    ["wanderlog_edit_flight", { flight: "NH890", arrive_time: "05:30", flight_ref: "NH890" }],
    ["wanderlog_update_hotel", { hotel: "#1", check_in: "2025-11-01", hotel_ref: "#1" }],
    ["wanderlog_copy_day", { source_day: "day 1", target_day: "day 2", day: "day 2" }],
  ])("rejects extra fields on %s before authentication", async (name, args) => {
    context.authenticated = false;
    expect(await callTool(name, args)).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("Input validation error") }],
    });
    expect(getUser).not.toHaveBeenCalled();
    expect(getEntry).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });
});

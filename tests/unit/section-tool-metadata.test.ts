import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { buildServer } from "../../src/server.ts";
import { bookingTrip, mockBookingContext, place } from "./helpers/booking-fixtures.ts";

describe("custom-section MCP tool metadata", () => {
  let client: Client;
  let server: ReturnType<typeof buildServer>;

  let entry: ReturnType<typeof mockBookingContext>["entry"];
  beforeEach(async () => {
    const trip = bookingTrip(
      {
        type: "normal",
        blocks: [1, 2, 3].map((id) => ({ id, type: "place", place: place("Starbucks") })),
      },
      { type: "normal", blocks: [] },
    );
    trip.itinerary.sections.forEach((section, i) =>
      Object.assign(section, { mode: "dayPlan", date: "2025-11-" + (13 + i) }),
    );
    const mock = mockBookingContext(trip);
    mock.ctx.authenticated = true;
    entry = mock.entry;
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    server = buildServer(mock.ctx);
    client = new Client({ name: "metadata-test", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
  });

  it.each([
    [
      "wanderlog_move_place",
      { place_ref: "2nd Starbucks on day 1", target_day: "day 2" },
      [[1, 3], [2]],
      [[1], [2, 3]],
    ],
    [
      "wanderlog_reorder_places",
      { place_ref: "2nd Starbucks", day: "day 1", position: 1 },
      [[2, 1, 3], []],
      [[1, 2, 3], []],
    ],
  ] as const)(
    "does not advertise safe replay when %s resolves an ordinal again",
    async (name, args, first, second) => {
      const tool = (await client.listTools()).tools.find((t) => t.name === name);
      expect(tool?.annotations?.idempotentHint).toBe(false);
      for (const expected of [first, second]) {
        const result = await client.callTool({
          name,
          arguments: { trip_key: entry.snapshot.key, ...args },
        });
        expect(result.isError).toBeFalsy();
        expect(entry.snapshot.itinerary.sections.map((s) => s.blocks.map((b) => b.id))).toEqual(
          expected,
        );
      }
    },
  );

  it("publishes lifecycle tools with explicit mutation annotations", async () => {
    const response = await client.listTools();
    const byName = new Map(response.tools.map((tool) => [tool.name, tool]));
    for (const [name, field] of [
      ["wanderlog_batch_add_places", "places"],
      ["wanderlog_shift_trip_dates", "days"],
    ] as const) {
      expect(byName.get(name)?.inputSchema).toMatchObject({
        required: ["trip_key", field],
        properties: { preview: { type: "boolean" } },
      });
    }

    expect(byName.get("wanderlog_add_section")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    expect(byName.get("wanderlog_update_section")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(byName.get("wanderlog_delete_section")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    for (const name of ["wanderlog_move_place", "wanderlog_reorder_places"]) {
      expect(byName.get(name)?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      });
    }
    const moveSchema = byName.get("wanderlog_move_place")?.inputSchema;
    expect(moveSchema?.required).toEqual(["trip_key"]);
    expect(Object.keys(moveSchema?.properties ?? {})).toEqual(
      expect.arrayContaining(["place_ref", "place_refs", "target_section", "target_day"]),
    );
    for (const name of ["wanderlog_reorder_sections", "wanderlog_sort_day"]) {
      expect(byName.get(name)?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }
  });

  it("publishes the checklist append tool and its filters", async () => {
    const { tools } = await client.listTools();
    const tool = tools.find(({ name }) => name === "wanderlog_add_checklist_item");
    expect(tool?.title).toBe("Add items to an existing checklist in a Wanderlog trip");
    expect(tool?.inputSchema).toMatchObject({
      required: ["trip_key", "items"],
      properties: {
        trip_key: { type: "string" },
        items: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
        checklist: { type: "string" },
        day: { type: "string" },
        section: { type: "string" },
      },
    });
    expect(tools.find(({ name }) => name === "wanderlog_add_checklist")?.description).toContain(
      "wanderlog_add_checklist_item",
    );
  });

  it("publishes trip editing and member tools with required selectors", async () => {
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    expect(byName.get("wanderlog_batch_annotate_places")?.inputSchema).toMatchObject({
      required: ["trip_key", "edits"],
      properties: {
        preview: { type: "boolean" },
        edits: { type: "array", minItems: 1, maxItems: 50, items: { required: ["place"] } },
      },
    });
    expect(byName.get("wanderlog_remove_payment")?.inputSchema.properties).toMatchObject({
      candidate_page: { type: "integer" },
      paid_at: { type: "string" },
    });
    expect(byName.get("wanderlog_edit_flight")?.annotations?.openWorldHint).toBe(true);
    const selectors = {
      list_collaborators: ["trip_key"],
      invite_collaborator: ["trip_key", "email", "confirm"],
      remove_collaborator: ["trip_key", "username", "confirm"],
      get_view_link: ["trip_key"],
      list_trip_media: ["trip_key"],
      update_trip_media: ["trip_key", "media_ref", "kind", "action"],
      copy_block: ["trip_key", "block"],
      copy_day: ["trip_key", "source_day", "target_day"],
      copy_trip: ["trip_key"],
      remove_booking: ["trip_key", "kind", "booking"],
      list_members: ["trip_key"],
      set_section_style: ["trip_key"],
      add_payment: ["trip_key", "from", "to", "amount", "currency"],
      remove_payment: ["trip_key", "from", "to", "amount", "currency"],
      set_simplify_debt: ["trip_key", "enabled"],
      edit_flight: ["trip_key", "flight"],
      edit_checklist_item: ["trip_key", "checklist", "item", "new_text"],
      remove_checklist_item: ["trip_key", "checklist", "item"],
      reorder_checklist_items: ["trip_key", "checklist", "item", "position"],
      set_travel_mode: ["trip_key", "day", "place_ref", "mode"],
      update_car_rental: ["trip_key", "rental"],
    };
    for (const [name, required] of Object.entries(selectors)) {
      const tool = byName.get("wanderlog_" + name);
      expect(tool?.inputSchema.required).toEqual(required);
      expect(tool?.annotations?.readOnlyHint).toBe(
        ["list_members", "list_collaborators", "list_trip_media"].includes(name),
      );
      expect(tool?.annotations?.destructiveHint).toBe(
        [
          "remove_collaborator",
          "update_trip_media",
          "invite_collaborator",
          "remove_booking",
          "edit_flight",
          "edit_checklist_item",
          "remove_checklist_item",
          "remove_payment",
        ].includes(name),
      );
    }
  });

  it("publishes optional filters for editing notes", async () => {
    const { tools } = await client.listTools();
    const tool = tools.find(({ name }) => name === "wanderlog_edit_note");
    expect(tool?.inputSchema).toMatchObject({
      required: ["trip_key", "old_text", "new_text"],
      properties: {
        day: { type: "string" },
        section: { type: "string" },
        checklist: { type: "string" },
        target: {
          type: "string",
          enum: ["note", "place_note", "checklist_title", "checklist_item"],
        },
      },
    });
  });
});

it("rejects misspelled preview controls before authentication or mutation", async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  let attempted = false;
  const server = buildServer({
    rest: {
      getUser: async () => {
        attempted = true;
        throw Error();
      },
    },
  } as unknown as AppContext);
  const client = new Client({ name: "preview-schema", version: "1" });
  try {
    await server.connect(a);
    await client.connect(b);
    const { tools } = await client.listTools();
    const guarded = tools.filter(
      (tool) => tool.inputSchema.properties?.preview_token && tool.inputSchema.properties.preview,
    );
    expect(guarded.length).toBeGreaterThanOrEqual(48);
    for (const tool of guarded)
      expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
    for (const extra of [{ preveiw: true }, { preview: "true" }, { preview: true, other: 1 }]) {
      const result = await client.callTool({
        name: "wanderlog_rename_day",
        arguments: { trip_key: "test", day: "day 1", heading: "new", ...extra },
      });
      expect(result.isError).toBe(true);
    }
    expect(attempted).toBe(false);
  } finally {
    await client.close();
    await server.close();
  }
});

it("publishes safe defaults and read-only metadata for history tools", async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = buildServer({} as AppContext);
  const client = new Client({ name: "history-schema", version: "1" });
  try {
    await server.connect(a);
    await client.connect(b);
    const { tools } = await client.listTools();
    for (const suffix of [
      "diff_backup",
      "list_operations",
      "undo_operation",
      "copy_between_trips",
    ]) {
      const tool = tools.find((t) => t.name === "wanderlog_" + suffix)!;
      const readOnly = ["diff_backup", "list_operations"].includes(suffix);
      expect(tool.annotations?.readOnlyHint).toBe(readOnly);
      expect(tool.inputSchema.additionalProperties).toBe(false);
      if (!readOnly) {
        expect(tool.inputSchema.required).not.toContain("preview");
        expect(tool.inputSchema.properties).toMatchObject({
          preview: { type: "boolean" },
          preview_token: { type: "string" },
        });
      }
    }
  } finally {
    await client.close();
    await server.close();
  }
});

it("publishes the export format and read-only metadata", async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = buildServer({} as AppContext);
  const client = new Client({ name: "export-schema", version: "1" });
  try {
    await server.connect(a);
    await client.connect(b);
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "wanderlog_export_itinerary");
    expect(tool).toMatchObject({
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: {
        additionalProperties: false,
        required: ["trip_key", "format"],
        properties: { format: { enum: ["markdown", "csv", "ics"] } },
      },
    });
  } finally {
    await client.close();
    await server.close();
  }
});

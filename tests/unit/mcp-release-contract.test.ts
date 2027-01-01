import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.ts";
import type { AppContext } from "../../src/context.ts";
import { WanderlogNotFoundError } from "../../src/errors.ts";
import { buildServer } from "../../src/server.ts";
import { buildLargeTrip } from "../fixtures/large-trip.ts";

const optimizationPreview = "wanderlog_optimize_itinerary";
const optimizationApply = "wanderlog_apply_itinerary_optimization";

type Tool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];

// Captured by paginating tools/list on v0.9.0 (471cb89) with optimization off and on.
const releasedTools = readFileSync(
  new URL("../fixtures/mcp-tools-v0.9.0.jsonl", import.meta.url),
  "utf8",
)
  .trimEnd()
  .split("\n")
  .map(
    (line) =>
      JSON.parse(line) as Pick<Tool, "name" | "inputSchema"> & {
        enabledByDefault: boolean;
      },
  );

async function listTools(client: Client) {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  const visited = new Set<string>();
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    tools.push(...page.tools);
    cursor = page.nextCursor;
    if (cursor) {
      expect(visited.has(cursor)).toBe(false);
      visited.add(cursor);
    }
  } while (cursor);
  expect(new Set(tools.map(({ name }) => name)).size).toBe(tools.length);
  return new Map(tools.map((tool) => [tool.name, tool]));
}

function expectReleasedInputs(tools: Map<string, Tool>, enabled: boolean) {
  for (const { name, inputSchema, enabledByDefault } of releasedTools) {
    if (!enabled && !enabledByDefault) {
      expect(tools.has(name), name).toBe(false);
      continue;
    }
    const schema = tools.get(name)?.inputSchema;
    expect(schema, name).toBeDefined();
    const validationSchema = JSON.parse(
      JSON.stringify(schema, (key, value: unknown) =>
        key === "description" && typeof value === "string" ? undefined : value,
      ),
    ) as unknown;
    const expected = structuredClone(inputSchema);
    if (name === optimizationPreview || name === optimizationApply) {
      // The only additions to the released inputs are optional local start bounds.
      const stops = expected.properties!.stops as { items: { properties: object } };
      const clock = { type: "string", pattern: "^(?:[01]\\d|2[0-3]):[0-5]\\d$" };
      Object.assign(stops.items.properties, { earliest: clock, latest: clock });
    }
    expect(validationSchema, name).toEqual(expected);
  }
}

describe("MCP release contract", () => {
  const getUser = vi.fn(async () => {
    throw new Error("Tests do not authenticate");
  });
  const trip = buildLargeTrip(4, 2);
  const read = vi.fn<AppContext["tripCache"]["read"]>();
  const invalidate = vi.fn();
  let context: AppContext;
  let client: Client;
  let server: ReturnType<typeof buildServer>;

  beforeEach(async () => {
    getUser.mockClear();
    read.mockReset().mockResolvedValue(trip);
    invalidate.mockClear();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    context = { rest: { getUser }, tripCache: { read, invalidate } } as unknown as AppContext;
    server = buildServer(context);
    client = new Client({ name: "mcp-contract-test", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
  });

  it("negotiates the packaged version and preserves the released default inputs", async () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    );
    expect(client.getServerVersion()).toMatchObject({
      name: manifest.name,
      version: manifest.version,
    });
    const lockfile = JSON.parse(
      readFileSync(new URL("../../package-lock.json", import.meta.url), "utf8"),
    );
    expect(lockfile).toMatchObject({
      name: manifest.name,
      version: manifest.version,
      packages: { "": { name: manifest.name, version: manifest.version } },
    });
    expect(client.getServerCapabilities()?.tools).toBeDefined();

    expectReleasedInputs(await listTools(client), false);
  });

  it("advertises matching optimization inputs and validates approvals before authentication", async () => {
    const config = loadConfig({
      WANDERLOG_COOKIE: "s%3Afake",
      WANDERLOG_ENABLE_OPTIMIZATION: "1",
    });
    const optedIn = buildServer({ config, rest: { getUser } } as unknown as AppContext);
    const optedInClient = new Client({ name: "mcp-opt-in-release", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await optedIn.connect(serverTransport);
      await optedInClient.connect(clientTransport);
      const tools = await listTools(optedInClient);
      expectReleasedInputs(tools, true);
      const preview = tools.get(optimizationPreview)!;
      const apply = tools.get(optimizationApply)!;
      expect(preview.title).toBeTruthy();
      expect(apply.title).toBeTruthy();
      expect(preview.description).toContain("read-only");
      expect(apply.description).toContain("after the user approves");
      expect(preview.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      });
      expect(apply.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      });
      expect(preview.inputSchema).toMatchObject({
        additionalProperties: false,
        required: ["trip_key", "days"],
        properties: {
          allow_day_changes: { default: false },
          mode: { enum: ["driving", "walking", "transit"] },
          days: {
            minItems: 1,
            maxItems: 7,
            items: {
              additionalProperties: false,
              properties: {
                breaks: { maxItems: 4, items: { additionalProperties: false } },
              },
            },
          },
          stops: { maxItems: 16, items: { additionalProperties: false } },
        },
      });
      expect(preview.inputSchema.properties).not.toHaveProperty("approval_token");
      expect(apply.inputSchema.additionalProperties).toBe(false);
      expect(apply.inputSchema.required).toEqual(["trip_key", "days", "approval_token"]);
      const { approval_token: token, ...applyProperties } = apply.inputSchema.properties!;
      expect(applyProperties).toEqual(preview.inputSchema.properties);
      expect(token).toMatchObject({ type: "string", pattern: "^[a-f0-9]{64}$" });

      const input = { trip_key: "fixture", days: [{ day: "day 1" }] };
      for (const [name, args] of [
        [optimizationApply, input],
        [optimizationApply, { ...input, approval_token: "a".repeat(63) }],
        [optimizationApply, { ...input, approval_token: "A".repeat(64) }],
        [optimizationPreview, { ...input, approval_token: "a".repeat(64) }],
        [optimizationPreview, { ...input, days: [{ day: "day 1", unknown_option: true }] }],
      ] as const) {
        const response = await optedInClient.callTool({ name, arguments: args });
        expect(response.isError, name).toBe(true);
      }
      expect(getUser).not.toHaveBeenCalled();
    } finally {
      await optedInClient.close();
      await optedIn.close();
    }
  });

  it("advertises selectors, approval controls and read-only hints for advanced tools", async () => {
    const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
    for (const [suffix, readOnlyHint, destructiveHint, required] of [
      ["list_trips", true, false, []],
      ["get_trip", true, false, ["trip_key"]],
      ["check_conflicts", true, false, ["trip_key"]],
      ["copy_between_trips", false, false, ["trip_key", "source_trip_key", "items"]],
      ["diff_backup", true, false, ["trip_key", "backup_id"]],
      ["list_operations", true, false, ["trip_key"]],
      ["undo_operation", false, true, ["trip_key", "operation_id"]],
      ["export_itinerary", true, false, ["trip_key", "format"]],
    ] as const) {
      const tool = tools.get("wanderlog_" + suffix);
      expect(tool?.annotations, suffix).toMatchObject({ readOnlyHint, destructiveHint });
      expect(new Set(tool?.inputSchema.required), suffix).toEqual(new Set(required));
      expect(tool?.title, suffix).toBeTruthy();
      expect(tool?.description, suffix).toBeTruthy();
    }
    expect(tools.get("wanderlog_check_conflicts")?.inputSchema.properties).toMatchObject({
      day: { type: "string" },
    });
    expect(tools.get("wanderlog_set_travel_mode")?.inputSchema).toMatchObject({
      additionalProperties: false,
      properties: {
        preview: { type: "boolean" },
        preview_token: { type: "string", pattern: "^[a-f0-9]{64}$" },
      },
    });
    expect(tools.get("wanderlog_copy_between_trips")?.inputSchema.properties).toMatchObject({
      items: {
        minItems: 1,
        maxItems: 50,
        items: {
          additionalProperties: false,
          properties: {
            source_day: { type: "string" },
            target_day: { type: "string" },
            new_section: { type: "string" },
          },
        },
      },
      preview: { type: "boolean" },
      preview_token: { type: "string" },
    });
    expect(tools.get("wanderlog_undo_operation")?.inputSchema.properties).toMatchObject({
      operation_id: { format: "uuid" },
      preview: { type: "boolean", default: true },
    });
    expect(tools.get("wanderlog_export_itinerary")?.inputSchema.properties).toMatchObject({
      format: { enum: ["markdown", "csv", "ics"] },
      start_date: { type: "string" },
      end_date: { type: "string" },
      timezone: { type: "string" },
      cursor: { type: "string" },
    });
  });

  it("preserves existing day selectors and refresh through callTool", async () => {
    context.authenticated = true;
    const getTrip = (day: string, refresh?: boolean) =>
      client.callTool({
        name: "wanderlog_get_trip",
        arguments: { trip_key: trip.key, day, ...(refresh === undefined ? {} : { refresh }) },
      });

    const ordinal = await getTrip("day 2");
    expect(ordinal).toMatchObject({
      content: [{ type: "text", text: expect.stringContaining("District 2") }],
    });
    expect(ordinal.isError).toBeUndefined();
    expect(await getTrip("Nov 2")).toEqual(ordinal);
    expect(await getTrip("2025-11-02", true)).toEqual(ordinal);
    expect(read.mock.calls).toEqual([[trip.key], [trip.key], [trip.key]]);
    expect(invalidate.mock.calls).toEqual([[trip.key]]);
    expect(getUser).not.toHaveBeenCalled();
  });

  it("preserves authentication, unresolved-trip and ambiguous-day errors", async () => {
    const getTrip = (day?: string) =>
      client.callTool({
        name: "wanderlog_get_trip",
        arguments: { trip_key: trip.key, ...(day ? { day } : {}) },
      });

    expect(await getTrip()).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringMatching(/^Authentication required\./) }],
    });
    expect(getUser).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();

    context.authenticated = true;
    read.mockRejectedValueOnce(new WanderlogNotFoundError("Trip"));
    expect(await getTrip()).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("Trip not found") }],
    });

    const repeatedDate = structuredClone(trip);
    const secondDay = repeatedDate.itinerary.sections.find(({ date }) => date === "2025-11-02")!;
    repeatedDate.itinerary.sections.push({ ...secondDay, id: 999, date: "2026-11-02" });
    read.mockResolvedValueOnce(repeatedDate);
    expect(await getTrip("Nov 2")).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining('Multiple days match "Nov 2"') }],
    });
  });

  it("rejects invalid export format and nested copy options before authentication", async () => {
    const exportResult = await client.callTool({
      name: "wanderlog_export_itinerary",
      arguments: { trip_key: "fixture", format: "xlsx" },
    });
    expect(exportResult.isError).toBe(true);
    const copyResult = await client.callTool({
      name: "wanderlog_copy_between_trips",
      arguments: {
        trip_key: "destination",
        source_trip_key: "source",
        items: [{ source_day: "day 1", target_day: "day 2", targt_day: "day 3" }],
      },
    });
    expect(copyResult.isError).toBe(true);
    expect(getUser).not.toHaveBeenCalled();
  });
});

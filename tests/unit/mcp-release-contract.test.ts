import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.ts";
import type { AppContext } from "../../src/context.ts";
import { buildServer } from "../../src/server.ts";

const optimizationPreview = "wanderlog_optimize_itinerary";
const optimizationApply = "wanderlog_apply_itinerary_optimization";

describe("MCP release contract", () => {
  const getUser = vi.fn(async () => {
    throw new Error("Tests do not authenticate");
  });
  let client: Client;
  let server: ReturnType<typeof buildServer>;

  beforeEach(async () => {
    getUser.mockClear();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    server = buildServer({ rest: { getUser } } as unknown as AppContext);
    client = new Client({ name: "mcp-contract-test", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
  });

  it("negotiates the packaged version and exposes distinct tool names", async () => {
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

    const names: string[] = [];
    let cursor: string | undefined;
    const visited = new Set<string>();
    do {
      const result = await client.listTools(cursor ? { cursor } : undefined);
      names.push(...result.tools.map(({ name }) => name));
      cursor = result.nextCursor;
      if (cursor) {
        expect(visited.has(cursor)).toBe(false);
        visited.add(cursor);
      }
    } while (cursor);
    expect(names).not.toHaveLength(0);
    expect(new Set(names).size).toBe(names.length);
    expect(names).not.toContain(optimizationPreview);
    expect(names).not.toContain(optimizationApply);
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
      const tools = new Map(
        (await optedInClient.listTools()).tools.map((tool) => [tool.name, tool]),
      );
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

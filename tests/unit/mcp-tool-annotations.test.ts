import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it, vi } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { buildServer } from "../../src/server.ts";

it("advertises read tools separately from tools with possible external side effects", async () => {
  const getUser = vi.fn();
  const server = buildServer({ rest: { getUser } } as unknown as AppContext);
  const client = new Client({ name: "mcp-tool-annotations", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
    for (const name of [
      "get_trip_url",
      "get_trip_forwarding_email",
      "search_places",
      "search_guides",
      "get_guide",
      "list_expenses",
      "list_journal",
    ]) {
      expect(tools.get(`wanderlog_${name}`)?.annotations, name).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      });
    }
    expect(tools.get("wanderlog_search_hotels")?.annotations).toEqual({
      readOnlyHint: false,
      openWorldHint: true,
    });
    expect(tools.get("wanderlog_create_trip")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    const batchAdd = tools.get("wanderlog_batch_add_places");
    expect(batchAdd?.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false });
    expect(getUser).not.toHaveBeenCalled();
  } finally {
    await client.close();
    await server.close();
  }
});

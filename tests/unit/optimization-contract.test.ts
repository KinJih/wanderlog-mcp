import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it } from "vitest";
import { loadConfig } from "../../src/config.ts";
import type { AppContext } from "../../src/context.ts";
import { buildServer } from "../../src/server.ts";

it.each([undefined, "0", "1"])(
  "exposes the read-only optimization tool only on opt-in (%s)",
  async (flag) => {
    const config = loadConfig({
      WANDERLOG_COOKIE: "s%3Afake",
      WANDERLOG_ENABLE_OPTIMIZATION: flag,
    });
    const server = buildServer({ config } as AppContext);
    const client = new Client({ name: "optimization-contract", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(a);
      await client.connect(b);
      const tool = (await client.listTools()).tools.find(
        ({ name }) => name === "wanderlog_optimize_itinerary",
      );
      if (flag === "1") {
        expect(tool?.annotations).toMatchObject({
          readOnlyHint: true,
          destructiveHint: false,
          openWorldHint: true,
        });
        expect(tool?.inputSchema).toMatchObject({
          additionalProperties: false,
          required: ["trip_key", "days"],
          properties: { days: { minItems: 1, maxItems: 7 }, allow_day_changes: { default: false } },
        });
      } else {
        expect(tool).toBeUndefined();
      }
    } finally {
      await client.close();
      await server.close();
    }
  },
);

it("redacts a private trip reference from MCP read errors", async () => {
  const tripKey = "private-test-key";
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = buildServer({
    authenticated: true,
    config: { enableOptimization: true },
    tripCache: {
      read: async () => {
        throw new Error(`Request failed at https://wanderlog.com/plan/${tripKey}`);
      },
    },
  } as unknown as AppContext);
  const client = new Client({ name: "optimization-contract", version: "1" });
  try {
    await server.connect(a);
    await client.connect(b);
    const response = await client.callTool({
      name: "wanderlog_optimize_itinerary",
      arguments: { trip_key: tripKey, days: [{ day: "day 1" }] },
    });
    expect(response.isError).toBe(true);
    expect(JSON.stringify(response.content)).toContain("Could not read");
    expect(JSON.stringify(response.content)).not.toContain(tripKey);
  } finally {
    await client.close();
    await server.close();
  }
});

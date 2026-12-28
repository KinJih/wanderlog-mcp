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

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it, vi } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import { buildServer } from "../../src/server.ts";
import { checklistTrip } from "../fixtures/checklist-trip.ts";

it("advertises read tools separately from tools with possible external side effects", async () => {
  const getUser = vi.fn();
  const server = buildServer({ rest: { getUser } } as unknown as AppContext);
  const client = new Client({ name: "mcp-tool-annotations", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
    expect(
      [...tools.values()].filter(({ annotations }) => !annotations).map(({ name }) => name),
    ).toEqual([]);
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
    for (const [name, annotations] of [
      ["backup_trip", { readOnlyHint: false, idempotentHint: false }],
      ["add_note", { readOnlyHint: false, destructiveHint: false, idempotentHint: false }],
      ["annotate_place", { readOnlyHint: false, destructiveHint: true, idempotentHint: false }],
      ["remove_place", { readOnlyHint: false, destructiveHint: true, idempotentHint: false }],
      ["update_trip_dates", { readOnlyHint: false, destructiveHint: true, idempotentHint: true }],
    ] as const) {
      expect(tools.get(`wanderlog_${name}`)?.annotations, name).toEqual({
        ...annotations,
        openWorldHint: true,
      });
    }
    expect(getUser).not.toHaveBeenCalled();
  } finally {
    await client.close();
    await server.close();
  }
});

it("advertises rename as an idempotent write across preview and confirmed submission", async () => {
  const entry = { snapshot: structuredClone(checklistTrip), version: 1 };
  const socket = {
    isSubscribed: true,
    version: 1,
    submit: vi.fn(async () => {
      socket.version += 1;
    }),
  };
  const ctx = {
    authenticated: true,
    pool: { get: () => socket },
    tripCache: {
      getEntry: async () => entry,
      applyLocalOp: (_tripKey: string, ops: Json0Op[], version: number) => {
        entry.snapshot = applyOp(entry.snapshot, ops);
        entry.version = version;
      },
    },
  } as unknown as AppContext;
  const server = buildServer(ctx);
  const client = new Client({ name: "mcp-tool-annotations", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const name = "wanderlog_rename_trip";
  const args = { trip_key: checklistTrip.key, title: "Revised trip title" };
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const listRename = async () =>
      (await client.listTools()).tools.find((tool) => tool.name === name);
    const { annotations } = (await listRename())!;
    expect(annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    });
    const preview = await client.callTool({ name, arguments: { ...args, preview: true } });
    expect(preview.isError).toBeUndefined();
    const content = preview.content as Array<{ type: string; text: string }>;
    const token = /preview_token: ([a-f0-9]{64})/.exec(content[0]!.text)?.[1];
    expect(token).toBeDefined();
    expect(entry.snapshot.title).toBe(checklistTrip.title);
    expect(socket.submit).not.toHaveBeenCalled();
    const saved = await client.callTool({
      name,
      arguments: { ...args, preview: false, preview_token: token },
    });
    expect(saved.isError).toBeUndefined();
    expect(entry.snapshot.title).toBe(args.title);
    const repeated = await client.callTool({ name, arguments: args });
    expect(repeated.isError).toBeUndefined();
    expect(socket.submit).toHaveBeenCalledOnce();
    expect((await listRename())?.annotations).toEqual(annotations);
  } finally {
    await client.close();
    await server.close();
  }
});

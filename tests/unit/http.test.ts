import { EventEmitter } from "node:events";
import type { Config } from "../../src/config.ts";
import { beforeEach, expect, it, vi } from "vitest";

const http = vi.hoisted(() => ({
  post: vi.fn(),
  listen: vi.fn(),
  getUser: vi.fn(async () => ({ id: 1 })),
  closeAll: vi.fn(),
  poolConfig: vi.fn(),
  handleRequest: vi.fn<() => Promise<void>>(),
}));
vi.mock("@modelcontextprotocol/sdk/server/express.js", () => ({
  createMcpExpressApp: () => ({
    post: http.post,
    get: vi.fn(),
    delete: vi.fn(),
    listen: http.listen,
  }),
}));
vi.mock("@modelcontextprotocol/sdk/server/streamableHttp.js", () => ({
  StreamableHTTPServerTransport: class {
    handleRequest = http.handleRequest;
    close() {}
  },
}));
vi.mock("../../src/transport/rest.js", () => ({
  RestClient: class {
    getUser = http.getUser;
  },
}));
vi.mock("../../src/transport/sharedb.js", () => ({
  ShareDBPool: class {
    constructor(config: Config) {
      http.poolConfig(config);
    }
    closeAll = http.closeAll;
  },
}));
vi.mock("../../src/server.js", () => ({
  buildServer: () => ({ connect: vi.fn(), close: vi.fn() }),
}));

beforeEach(() => {
  vi.resetModules();
  http.post.mockClear();
  http.listen.mockClear();
  http.getUser.mockClear();
  http.closeAll.mockClear();
  http.poolConfig.mockClear();
});

it("keeps a shared context through a long request and evicts it after an idle TTL", async () => {
  vi.useFakeTimers();
  vi.stubEnv("WANDERLOG_WS_TIMEOUT_MS", "600000");
  vi.stubEnv("WANDERLOG_ENABLE_OPTIMIZATION", "1");
  const on = vi.spyOn(process, "on");
  try {
    await import("../../src/http.ts");
    const handle = http.post.mock.calls[0]![1];
    const request = { headers: { authorization: "Bearer s%3Atest.signature" } };
    const minute = 60_000;
    http.handleRequest.mockImplementationOnce(async () => {
      // A six-minute handshake and a seven-minute subscription each meet their deadline.
      await new Promise((resolve) => setTimeout(resolve, 6 * minute));
      await new Promise((resolve) => setTimeout(resolve, 7 * minute));
    });
    const long = handle(request, new EventEmitter());
    const short = handle(request, new EventEmitter());
    await short;
    expect(http.getUser).toHaveBeenCalledTimes(1);
    expect(http.poolConfig).toHaveBeenCalledWith(
      expect.objectContaining({ wsTimeoutMs: 600_000, enableOptimization: true }),
    );
    await vi.advanceTimersByTimeAsync(12 * minute);
    expect(http.closeAll).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(minute);
    await long;
    await vi.advanceTimersByTimeAsync(10 * minute);
    expect(http.closeAll).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(minute);
    expect(http.closeAll).toHaveBeenCalledTimes(1);
  } finally {
    for (const [signal, listener] of on.mock.calls) {
      if (signal === "SIGINT" || signal === "SIGTERM") process.off(signal, listener);
    }
    on.mockRestore();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});

it("rejects an invalid HTTP timeout at startup before listening", async () => {
  vi.resetModules();
  http.listen.mockClear();
  vi.stubEnv("WANDERLOG_WS_TIMEOUT_MS", "600001");
  try {
    await expect(import("../../src/http.ts")).rejects.toThrow(
      /WANDERLOG_WS_TIMEOUT_MS.*1 to 600000/,
    );
    expect(http.listen).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("rejects a cookie sent in a ?token= query parameter instead of an Authorization header", async () => {
  vi.resetModules();
  http.post.mockClear();
  http.getUser.mockClear();
  const on = vi.spyOn(process, "on");
  try {
    await import("../../src/http.ts");
    const handle = http.post.mock.calls[0]![1];
    const json = vi.fn();
    const res = Object.assign(new EventEmitter(), {
      status: vi.fn(() => ({ json })),
    });
    await handle({ headers: {}, url: "/mcp?token=s%3Atest.signature" }, res);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          message: expect.stringContaining("Authorization header"),
        }),
      }),
    );
    expect(http.getUser).not.toHaveBeenCalled();
  } finally {
    for (const [signal, listener] of on.mock.calls) {
      if (signal === "SIGINT" || signal === "SIGTERM") process.off(signal, listener);
    }
    on.mockRestore();
  }
});

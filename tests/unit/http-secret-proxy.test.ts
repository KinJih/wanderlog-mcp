import { afterEach, expect, it, vi } from "vitest";
import https from "node:https";

const marker = `__SECRET[codex_secret_${"a1".repeat(16)}]__`;

async function setup(setGlobalProxyFromEnv?: () => void) {
  vi.resetModules();
  vi.stubEnv("HTTPS_PROXY", "http://localhost:9999");
  vi.stubEnv("NODE_USE_ENV_PROXY", undefined);
  vi.stubEnv("WANDERLOG_COOKIE", marker);
  vi.doMock("node:http", () => ({ setGlobalProxyFromEnv }));
  return import("../../src/config.ts");
}

afterEach(() => {
  vi.doUnmock("node:http");
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

it("initializes the environment proxy once and uses the updated HTTPS agent for ws", async () => {
  const agent = new https.Agent();
  const enable = vi.fn(() => {
    vi.spyOn(https, "globalAgent", "get").mockReturnValue(agent);
  });
  const { loadConfig } = await setup(enable);
  vi.stubEnv("WANDERLOG_COOKIE", "s%3Atest.signature");
  expect(loadConfig().wsAgent).toBeUndefined();
  expect(enable).not.toHaveBeenCalled();
  vi.stubEnv("WANDERLOG_COOKIE", marker);
  expect(loadConfig().wsAgent).toBe(agent);
  expect(loadConfig().cookieHeader).toBe(`connect.sid=${marker}`);
  expect(enable).toHaveBeenCalledOnce();
});

it("requires proxy support on older runtimes unless enabled at startup", async () => {
  const { loadConfig } = await setup();
  vi.spyOn(process, "execArgv", "get").mockReturnValue([]);
  expect(() => loadConfig()).toThrow(/environment proxy support/);
  vi.stubEnv("NODE_USE_ENV_PROXY", "1");
  expect(loadConfig().wsAgent).toBe(https.globalAgent);
});

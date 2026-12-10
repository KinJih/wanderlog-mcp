import { describe, expect, it } from "vitest";
import { loadConfig, normalizeCookie } from "../../src/config.ts";
import { WanderlogValidationError } from "../../src/errors.ts";

describe("normalizeCookie", () => {
  it("wraps a bare s%3A... value in connect.sid=", () => {
    const result = normalizeCookie("s%3AabcDEF123.signature");
    expect(result).toBe("connect.sid=s%3AabcDEF123.signature");
  });

  it("wraps a bare s: value (unencoded) in connect.sid=", () => {
    const result = normalizeCookie("s:abcDEF123.signature");
    expect(result).toBe("connect.sid=s:abcDEF123.signature");
  });

  it("passes through a full connect.sid=... value", () => {
    const input = "connect.sid=s%3AabcDEF123.signature";
    expect(normalizeCookie(input)).toBe(input);
  });

  it("passes through a multi-cookie header", () => {
    const input = "connect.sid=s%3AabcDEF123.signature; other=value";
    expect(normalizeCookie(input)).toBe(input);
  });

  it("trims leading and trailing whitespace", () => {
    expect(normalizeCookie("  s%3Axyz.sig  ")).toBe("connect.sid=s%3Axyz.sig");
  });

  it("rejects empty strings", () => {
    expect(() => normalizeCookie("")).toThrow(WanderlogValidationError);
    expect(() => normalizeCookie("   ")).toThrow(WanderlogValidationError);
  });

  it("rejects values that don't look like connect.sid cookies", () => {
    expect(() => normalizeCookie("random garbage")).toThrow(WanderlogValidationError);
    expect(() => normalizeCookie("jwt=eyJhbGci...")).toThrow(WanderlogValidationError);
  });
});

describe("loadConfig", () => {
  it("loads with WANDERLOG_COOKIE set", () => {
    const config = loadConfig({
      WANDERLOG_COOKIE: "s%3Atest.signature",
    } as NodeJS.ProcessEnv);

    expect(config.cookieHeader).toBe("connect.sid=s%3Atest.signature");
    expect(config.baseUrl).toBe("https://wanderlog.com");
    expect(config.wsBaseUrl).toBe("wss://wanderlog.com");
    expect(config.userAgent).toContain("Mozilla");
  });

  it("throws actionable error when WANDERLOG_COOKIE is missing", () => {
    expect(() => loadConfig({} as NodeJS.ProcessEnv)).toThrow(WanderlogValidationError);
  });

  it("allows base URL override", () => {
    const config = loadConfig({
      WANDERLOG_COOKIE: "s%3Atest.sig",
      WANDERLOG_BASE_URL: "https://staging.wanderlog.com",
    } as NodeJS.ProcessEnv);

    expect(config.baseUrl).toBe("https://staging.wanderlog.com");
  });

  it("reads an optional WebSocket timeout in milliseconds", () => {
    const base = { WANDERLOG_COOKIE: "s%3Atest.sig" };
    expect(loadConfig(base as NodeJS.ProcessEnv).wsTimeoutMs).toBeUndefined();
    expect(
      loadConfig({ ...base, WANDERLOG_WS_TIMEOUT_MS: "600000" } as NodeJS.ProcessEnv).wsTimeoutMs,
    ).toBe(600_000);
    expect(loadConfig({ ...base, WANDERLOG_WS_TIMEOUT_MS: " 1 " }).wsTimeoutMs).toBe(1);
  });

  it.each(["", " ", "0", "-3", "1.2", "1e3", "0x30", "5 min", "600001", "2147483648"])(
    "rejects invalid WebSocket timeout %j",
    (raw) => {
      expect(() =>
        loadConfig({ WANDERLOG_COOKIE: "s%3Atest.sig", WANDERLOG_WS_TIMEOUT_MS: raw }),
      ).toThrow(/WANDERLOG_WS_TIMEOUT_MS.*1 to 600000/);
    },
  );
});

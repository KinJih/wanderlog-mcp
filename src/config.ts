import https from "node:https";
import * as http from "node:http";
import { WanderlogValidationError } from "./errors.js";

export type Config = {
  cookieHeader: string;
  wsAgent?: https.Agent;
  baseUrl: string;
  wsBaseUrl: string;
  userAgent: string;
  defaultCurrency?: string;
  wsTimeoutMs?: number;
  backupDir?: string;
  enableOptimization?: boolean;
};

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";

/**
 * Normalizes a cookie value into a valid Cookie header.
 *
 * Accepts:
 *   - `s%3A...`                           → wraps as `connect.sid=s%3A...`
 *   - `connect.sid=s%3A...`               → passes through
 *   - `connect.sid=s%3A...; other=x`      → passes through
 *
 * Surrounding whitespace is trimmed first. Rejects empty strings, values with
 * control or non-ASCII characters inside (the error never echoes the value),
 * and obviously malformed values.
 */
export function normalizeCookie(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new WanderlogValidationError(
      "WANDERLOG_COOKIE is empty",
      "Set WANDERLOG_COOKIE to the connect.sid cookie value from wanderlog.com.",
    );
  }

  if (/[^\x20-\x7e]/.test(trimmed)) {
    throw new WanderlogValidationError(
      "WANDERLOG_COOKIE contains control or non-ASCII characters",
      "Paste the connect.sid value on a single line, exactly as shown in DevTools.",
    );
  }

  if (trimmed.includes("__SECRET[")) {
    throw new WanderlogValidationError(
      "HTTP Secret markers are only supported via WANDERLOG_COOKIE.",
    );
  }

  if (trimmed.includes("connect.sid=")) {
    return trimmed;
  }

  if (trimmed.startsWith("s%3A") || trimmed.startsWith("s:")) {
    return `connect.sid=${trimmed}`;
  }

  throw new WanderlogValidationError(
    "WANDERLOG_COOKIE does not look like a connect.sid cookie",
    "Expected a value starting with 's%3A' or 'connect.sid=s%3A'. Copy the exact value from DevTools → Application → Cookies → wanderlog.com → connect.sid.",
  );
}

// Cloud replaces this opaque marker in outbound headers for allowlisted hosts.
// Only trust it in the server environment, never as an incoming MCP credential.
const HTTP_SECRET = /^__SECRET\[codex_secret_[a-f0-9]{32}\]__$/;
let proxyConfigured = false;

function environmentCredentials(
  raw: string,
  env: NodeJS.ProcessEnv,
): Pick<Config, "cookieHeader" | "wsAgent"> {
  const value = raw.trim();
  if (!HTTP_SECRET.test(value)) return { cookieHeader: normalizeCookie(raw) };

  // Both fetch and ws (via https.request) must use the Cloud egress proxy.
  if (env === process.env && !proxyConfigured && (env.HTTPS_PROXY || env.https_proxy)) {
    if ("setGlobalProxyFromEnv" in http && typeof http.setGlobalProxyFromEnv === "function") {
      http.setGlobalProxyFromEnv();
      proxyConfigured = true;
    } else if (!process.execArgv.includes("--use-env-proxy") && env.NODE_USE_ENV_PROXY !== "1") {
      throw new WanderlogValidationError(
        "HTTP Secrets require Node.js with environment proxy support. Use Node.js 24.14+.",
      );
    }
  }
  // ws supplies createConnection, so it needs an explicit proxy-aware agent.
  return { cookieHeader: `connect.sid=${value}`, wsAgent: https.globalAgent };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const raw = env.WANDERLOG_COOKIE;
  if (!raw) {
    throw new WanderlogValidationError(
      "WANDERLOG_COOKIE environment variable is not set",
      "Set WANDERLOG_COOKIE in your MCP config. See README for how to capture the cookie.",
    );
  }

  return {
    ...environmentCredentials(raw, env),
    backupDir: env.WANDERLOG_BACKUP_DIR,
    ...(env.WANDERLOG_ENABLE_OPTIMIZATION === "1" ? { enableOptimization: true } : {}),
    baseUrl: env.WANDERLOG_BASE_URL ?? "https://wanderlog.com",
    wsBaseUrl: env.WANDERLOG_WS_BASE_URL ?? "wss://wanderlog.com",
    userAgent: env.WANDERLOG_USER_AGENT ?? DEFAULT_USER_AGENT,
    defaultCurrency: env.WANDERLOG_DEFAULT_CURRENCY,
    wsTimeoutMs: parseWsTimeout(env.WANDERLOG_WS_TIMEOUT_MS),
  };
}

const MAX_WS_TIMEOUT_MS = 600_000;

export function parseWsTimeout(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  const ms = Number(value);
  if (!/^\d+$/.test(value) || ms < 1 || ms > MAX_WS_TIMEOUT_MS) {
    throw new WanderlogValidationError(
      `WANDERLOG_WS_TIMEOUT_MS must be a decimal integer from 1 to ${MAX_WS_TIMEOUT_MS} milliseconds.`,
    );
  }
  return ms;
}

import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.ts";
import { RestClient } from "../../src/transport/rest.ts";
import { getTrip } from "../../src/tools/get-trip.ts";
import { createContext } from "../../src/context.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("keeps invalid authentication response text out of startup diagnostics", async () => {
  const cookie = "s%3Afake";
  vi.stubGlobal("fetch", async () => new Response(cookie));
  const rest = new RestClient(loadConfig({ WANDERLOG_COOKIE: cookie }));
  await expect(rest.getUser()).rejects.toMatchObject({
    code: "parse_error",
    message: "Invalid JSON in Wanderlog response.",
  });
});

it.each([0, 404, 422, 503])(
  "omits private URLs and transport details from trip errors (%i)",
  async (status) => {
    vi.stubEnv("WANDERLOG_COOKIE", "s%3Afake");
    vi.stubGlobal("fetch", async () => {
      if (!status) throw new Error("private@example.test connect.sid=s%3Afake");
      return new Response(null, { status });
    });
    const result = await getTrip(createContext(), { trip_key: "private-trip-key" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).not.toMatch(/private|connect\.sid|s%3Afake|\/api\//);
    expect(result.content[0]!.text).toMatch(
      status === 404 ? /not found/ : status ? new RegExp(String(status)) : /request failed/,
    );
  },
);

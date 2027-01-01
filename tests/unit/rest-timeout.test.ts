import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.ts";
import { RestClient } from "../../src/transport/rest.ts";

const rest = new RestClient(loadConfig({ WANDERLOG_COOKIE: "s%3Afake" }));

afterEach(() => {
  vi.unstubAllGlobals();
});

function stalledFetch(stage: "headers" | "body") {
  const aborted = vi.fn();
  const reading = vi.fn();
  vi.stubGlobal("fetch", async (_url: string, { signal }: RequestInit) => {
    const stall = () =>
      new Promise<never>((_, reject) => {
        signal!.addEventListener(
          "abort",
          () => {
            aborted();
            reject(signal!.reason);
          },
          { once: true },
        );
      });
    if (stage === "headers") return stall();
    return {
      ok: true,
      status: 200,
      json: () => {
        reading();
        return stall();
      },
    };
  });
  return { aborted, reading };
}

it.each(["headers", "body"] as const)(
  "aborts delayed %s using the caller's timeout",
  async (stage) => {
    const { aborted, reading } = stalledFetch(stage);
    await expect(rest.getDistanceInfo("a", "b", { timeoutMs: 20 })).rejects.toMatchObject({
      code: "network",
      message: "Wanderlog GET request failed.",
    });
    expect(aborted).toHaveBeenCalledOnce();
    expect(reading).toHaveBeenCalledTimes(stage === "body" ? 1 : 0);
  },
);

it("propagates external cancellation during body consumption without exposing the reason", async () => {
  const { aborted, reading } = stalledFetch("body");
  const controller = new AbortController();
  const pending = rest.getTripResources("trip", { signal: controller.signal, timeoutMs: 3000 });
  await Promise.resolve();
  expect(reading).toHaveBeenCalledOnce();
  controller.abort(new Error("private detail"));
  await expect(pending).rejects.toMatchObject({
    code: "network",
    message: "Wanderlog GET request failed.",
  });
  expect(aborted).toHaveBeenCalledOnce();
});

it("leaves ordinary trip, resource and directions reads free of optimization timeouts", async () => {
  const fetch = vi.fn(async (_url: string, _options: RequestInit) =>
    Response.json({ tripPlan: {}, resources: {}, data: {} }),
  );
  vi.stubGlobal("fetch", fetch);
  await rest.getTrip("trip");
  await rest.getTripResources("trip");
  await rest.getDistanceInfo("a", "b");
  expect(fetch.mock.calls.map(([, options]) => options.signal)).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
  await rest.getTrip("trip", { timeoutMs: 1000 });
  expect(fetch.mock.calls[3]?.[1].signal).toBeInstanceOf(AbortSignal);
});

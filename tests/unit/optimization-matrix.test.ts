import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { WanderlogAuthError } from "../../src/errors.ts";
import {
  buildOptimizationMatrix,
  MAX_OPTIMIZATION_STOPS,
  type OptimizationStop,
} from "../../src/tools/optimization-matrix.ts";
import type { DistanceInfo, TripResources } from "../../src/types.ts";

function route(seconds: number, meters: number) {
  return {
    route: { duration: { value: seconds, text: "" }, distance: { value: meters, text: "" } },
  };
}

function setup() {
  vi.useFakeTimers();
  const resources = vi.fn(async (): Promise<TripResources> => ({}));
  const lookup = vi.fn(
    async (_from: string, _to: string, _opts: { timeoutMs: number }): Promise<DistanceInfo> => ({}),
  );
  const ctx = {
    rest: { getTripResources: resources, getDistanceInfo: lookup },
  } as unknown as AppContext;
  async function build(stops: OptimizationStop[], mode?: keyof DistanceInfo) {
    const pending = buildOptimizationMatrix(ctx, "test-trip", stops, mode);
    await vi.runAllTimersAsync();
    return pending;
  }
  return { ctx, build, resources, lookup };
}

const home = { id: "home", placeId: "a", location: { lat: 0, lng: 0 } };
const park = {
  id: "park",
  placeId: "b",
  location: { lat: 0, lng: 0.01 },
  mode: "walking",
} as const;

describe("optimization travel matrix", () => {
  afterEach(() => vi.useRealTimers());

  it("prefers trip resources and preserves directions, incoming modes and self legs", async () => {
    const { build, resources, lookup } = setup();
    resources.mockResolvedValue({
      distancesBetweenPlaces: { '["a","b","walking"]': route(61, 100) },
    });
    lookup.mockResolvedValue({ driving: route(183, 1000) });
    const matrix = await build([home, park]);
    expect(resources).toHaveBeenCalledExactlyOnceWith("test-trip", { timeoutMs: 3000 });
    expect(lookup).toHaveBeenCalledExactlyOnceWith("b", "a", { timeoutMs: 3000 });
    expect(matrix.get("home", "park")).toEqual({
      mode: "walking",
      source: "known",
      minutes: 2,
      distanceMeters: 100,
    });
    expect(matrix.get("park", "home")).toEqual({
      mode: "driving",
      source: "known",
      minutes: 4,
      distanceMeters: 1000,
    });
    expect(matrix.get("park", "park")).toEqual({
      mode: "walking",
      source: "known",
      minutes: 0,
      distanceMeters: 0,
    });
  });

  it("deduplicates repeated routing locations and honors the explicit mode", async () => {
    const { build, lookup } = setup();
    lookup.mockResolvedValue({ transit: route(600, 500) });
    const matrix = await build([home, park, { ...park, id: "second park" }], "transit");
    expect(lookup.mock.calls).toEqual([
      ["a", "b", { timeoutMs: 3000 }],
      ["b", "a", { timeoutMs: 3000 }],
    ]);
    expect(matrix.get("home", "second park")).toEqual({
      mode: "transit",
      source: "known",
      minutes: 10,
      distanceMeters: 500,
    });
    expect(matrix.get("park", "second park")).toMatchObject({ source: "known", minutes: 0 });
  });

  it("uses route distances from a lookup when the cached walking distance is invalid", async () => {
    const { build, resources, lookup } = setup();
    resources.mockResolvedValue({
      distancesBetweenPlaces: { '["a","b","walking"]': route(61, -1) },
    });
    lookup.mockResolvedValue({ walking: route(120, 100) });
    const matrix = await build([home, park]);
    expect(matrix.get("home", "park")).toMatchObject({
      source: "known",
      minutes: 2,
      distanceMeters: 100,
    });
  });

  it("estimates on the selected mode when valid coordinates exist and explains missing data", async () => {
    const { build, resources, lookup } = setup();
    resources.mockRejectedValue(new Error("private path"));
    lookup.mockRejectedValue(new Error("private route data"));
    const matrix = await build([
      home,
      park,
      { ...park, id: "far", location: { lat: 100, lng: 0 } },
    ]);
    expect(matrix.get("home", "park")).toEqual({
      mode: "walking",
      source: "estimated",
      minutes: 14,
      distanceMeters: 1112,
    });
    expect(matrix.get("park", "home")).toMatchObject({
      mode: "driving",
      source: "estimated",
      minutes: 3,
    });
    expect(matrix.get("home", "far")).toEqual({
      mode: "walking",
      source: "missing",
      reason:
        "Cached routes unavailable. Directions lookup failed. Coordinates unavailable or invalid.",
    });
  });

  it("does not request routes for coordinate-only stops", async () => {
    const { build, resources, lookup } = setup();
    const matrix = await build([home, { ...park, placeId: undefined }]);
    expect(matrix.get("home", "park").source).toBe("estimated");
    expect(resources).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it("caps and spaces directions lookups while prioritizing baseline legs", async () => {
    const { build, lookup } = setup();
    const stops = Array.from({ length: 20 }, (_, i) => ({ id: String(i), placeId: String(i) }));
    const start = Date.now();
    const matrix = await build(stops);
    expect(matrix.lookupCount).toBe(15);
    expect(lookup).toHaveBeenCalledTimes(15);
    expect(lookup).toHaveBeenNthCalledWith(1, "0", "1", { timeoutMs: 3000 });
    expect(lookup).toHaveBeenNthCalledWith(15, "14", "15", { timeoutMs: 3000 });
    expect(matrix.get("15", "16")).toMatchObject({
      source: "missing",
      reason: expect.stringContaining("lookup budget exhausted"),
    });
    expect(Date.now() - start).toBe(14 * 400);
  });

  it("caps stalled requests at the remaining time in each nine-second phase", async () => {
    const { build, lookup } = setup();
    const stops = Array.from({ length: 16 }, (_, i) => ({ id: String(i), placeId: String(i) }));
    const start = Date.now();
    const starts: number[] = [];
    lookup.mockImplementation(() => {
      starts.push(Date.now() - start);
      return new Promise(() => {});
    });
    const matrix = await build(stops);
    expect(Date.now() - start).toBe(9000);
    const pending = matrix.verify(
      stops.slice(1).map((stop, i) => ({ fromId: stop.id, toId: String(i) })),
    );
    await vi.runAllTimersAsync();
    expect(await pending).toBe(true);
    expect(Date.now() - start).toBe(18000);
    expect(lookup.mock.calls.map(([, , options]) => options.timeoutMs)).toEqual(
      starts.map((ms) => Math.min(3000, 9000 - (ms % 9000))),
    );
    expect(lookup.mock.calls.some(([, , options]) => options.timeoutMs < 3000)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["resources", "lookup"] as const)(
    "surfaces authentication errors from %s",
    async (source) => {
      const mock = setup();
      mock[source].mockRejectedValue(new WanderlogAuthError());
      await expect(
        buildOptimizationMatrix(mock.ctx, "test-trip", [home, park]),
      ).rejects.toBeInstanceOf(WanderlogAuthError);
    },
  );

  it("stops queued workers after an authentication failure", async () => {
    const { ctx, lookup } = setup();
    lookup.mockRejectedValue(new WanderlogAuthError());
    await expect(buildOptimizationMatrix(ctx, "trip", [home, park])).rejects.toBeInstanceOf(
      WanderlogAuthError,
    );
    await vi.runAllTimersAsync();
    expect(lookup).toHaveBeenCalledOnce();
  });

  it("rejects unsupported stop counts and duplicate identities before routing", async () => {
    const { ctx, resources, lookup } = setup();
    await expect(
      buildOptimizationMatrix(
        ctx,
        "test-trip",
        Array.from({ length: MAX_OPTIMIZATION_STOPS + 1 }, () => home),
      ),
    ).rejects.toThrow("at most");
    await expect(buildOptimizationMatrix(ctx, "test-trip", [home, home])).rejects.toThrow(
      "distinct identities",
    );
    expect(resources).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });
});

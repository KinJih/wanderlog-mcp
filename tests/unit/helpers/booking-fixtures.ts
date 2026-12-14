// Adapted from shaikhspeare/wanderlog-mcp PR #93 (8056607, MIT)
import { vi } from "vitest";
import type { AppContext } from "../../../src/context.ts";
import { applyOp, type Json0Op } from "../../../src/ot/apply.ts";
import type { PlaceData, Section, TripPlan } from "../../../src/types.ts";
import { mixedBlocksTrip } from "../../fixtures/mixed-blocks-trip.ts";

export const place = (name: string): PlaceData => ({ name, place_id: name });

export function bookingTrip(...sections: Array<Pick<Section, "type" | "blocks">>): TripPlan {
  return {
    ...mixedBlocksTrip,
    itinerary: {
      sections: sections.map((section, index) => ({
        id: index + 1,
        mode: "placeList",
        heading: section.type,
        date: null,
        ...section,
      })),
    },
  };
}

export function mockBookingContext(trip: TripPlan) {
  const client = {
    isSubscribed: true,
    version: 1,
    submit: vi.fn(async (_ops: Json0Op[]) => {
      client.version += 1;
    }),
  };
  const entry = {
    snapshot: structuredClone(trip),
    version: 1,
    geos: [{ latitude: 25, longitude: 121 }],
    client,
  };
  let currentEntry = entry;
  const rest = {
    searchPlacesAutocomplete: vi.fn(async ({ input }: { input: string }) => [{ place_id: input }]),
    getPlaceDetails: vi.fn(async (name: string) => place(name)),
    getPlacePhotos: vi.fn(async () => ["test-photo"]),
  };
  const cache = {
    getEntry: vi.fn(async () => currentEntry),
    get: vi.fn(async () => currentEntry.snapshot),
    read: vi.fn(async () => currentEntry.snapshot),
    applyLocalOp: vi.fn((_key: string, ops: Json0Op[], version: number) => {
      currentEntry.snapshot = applyOp(currentEntry.snapshot, ops);
      currentEntry.version = version;
    }),
    invalidate: vi.fn(),
  };
  const ctx = {
    userId: 1,
    rest,
    pool: { get: () => client },
    tripCache: cache,
  } as unknown as AppContext;
  function refreshAfterSubmit(change: (saved: TripPlan) => void) {
    client.submit.mockImplementationOnce(async (ops) => {
      const saved = applyOp(currentEntry.snapshot, ops);
      change(saved);
      client.version += 2;
      cache.getEntry.mockImplementationOnce(async () => {
        currentEntry = { ...currentEntry, snapshot: saved, version: client.version };
        return currentEntry;
      });
    });
  }

  return { ctx, entry, client, submit: client.submit, rest, cache, refreshAfterSubmit };
}

// Adapted from shaikhspeare/wanderlog-mcp PR #93 (8056607, MIT)
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError } from "../errors.js";
import { formatTrip } from "../formatters/trip-summary.js";
import { listBookings } from "../resolvers/booking-ref.js";
import { resolveDay } from "../resolvers/day.js";

export const getTripInputSchema = {
  trip_key: z
    .string()
    .min(1)
    .describe("The unique trip key from wanderlog_list_trips (e.g. 'vzyrsyhgxvonvxcz'). Required."),
  day: z
    .string()
    .optional()
    .describe(
      "Optional filter to a single day. Accepts 'day 2', 'May 4', or ISO '2026-05-04'. Omit to return the whole trip.",
    ),
  response_format: z
    .enum(["concise", "detailed"])
    .default("concise")
    .describe(
      "Output verbosity. 'concise' (default) is a readable summary grouped by day; 'detailed' adds addresses, phone numbers, ratings, saved travel modes and check-in dates.",
    ),
  refresh: z
    .boolean()
    .optional()
    .describe(
      "Reload the trip from Wanderlog instead of answering from this server's live copy. Use it to verify a batch of edits or to pick up changes made elsewhere; it reconnects, so it is slower.",
    ),
};

export const getTripDescription = `
Returns the itinerary for one Wanderlog trip: the hotels list, the "places to visit" list, and
each day's scheduled places.

Use concise format for summarizing or answering questions about a trip in natural language.
Use detailed format when the user asks for specific info like addresses, phone numbers,
hotel check-in/out dates, the numeric trip id, or the trip's forwarding email address.

If you don't know the trip_key, call wanderlog_list_trips first to find it.
`.trim();

type Args = {
  trip_key: string;
  day?: string;
  response_format?: "concise" | "detailed";
  refresh?: boolean;
};

export async function getTrip(
  ctx: AppContext,
  args: Args,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  try {
    // The live copy applies our own ops untransformed, so it can drift from the
    // server when someone edits the trip at the same time.
    if (args.refresh) ctx.tripCache.invalidate(args.trip_key);
    const trip = await ctx.tripCache.read(args.trip_key);
    const daySection = args.day ? resolveDay(trip, args.day) : undefined;
    const hotelIndices: number[][] = [];
    for (const { sectionIndex, blockIndex, index } of listBookings(trip, "hotel")) {
      if (index !== undefined) (hotelIndices[sectionIndex] ??= [])[blockIndex] = index;
    }
    const text = formatTrip(trip, args.response_format ?? "concise", daySection, hotelIndices);
    return { content: [{ type: "text", text }] };
  } catch (err) {
    const e =
      err instanceof WanderlogError
        ? err.toUserMessage()
        : `Unexpected error: ${(err as Error).message}`;
    return { content: [{ type: "text", text: e }], isError: true };
  }
}

// Booking removal inspired by ajivatthamaka/wanderlog-mcp commit 5a43e2e (MIT).
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import { resolveBookingRef } from "../resolvers/booking-ref.js";
import type { TripPlan, ToolResult } from "../types.js";
import { blockLabel } from "./block-ref.js";
import { findBlocksById, requireBookingBlockId } from "./bookings-shared.js";
import { resolveFlightRef } from "./flights.js";
import { submitOp } from "./shared.js";

export const removeBookingInputSchema = {
  trip_key: z.string().min(1),
  kind: z.enum(["hotel", "transit", "rental_car", "flight"]),
  booking: z
    .string()
    .trim()
    .min(1)
    .describe(
      "Hotel name, transit or rental route, or #N in full-trip order for that kind. For flights use the code and optional route, e.g. XY123 DEN-SEA.",
    ),
};
export const removeBookingDescription =
  "Remove one booking from the itinerary after confirming the intended record. Does not cancel any reservation with a provider. Related expenses remain in the budget. Do not retry blindly.";
type Args = z.infer<z.ZodObject<typeof removeBookingInputSchema>>;

function selectBooking(trip: TripPlan, { kind, booking }: Args) {
  if (/^(?:[+-]?\d+|id:.*)$/i.test(booking))
    throw new WanderlogValidationError("Use #N for an index or provide a named booking.");
  if (kind !== "flight") {
    try {
      return resolveBookingRef(trip, booking, kind === "rental_car" ? "rentalCar" : kind);
    } catch (error) {
      if (
        error instanceof WanderlogError &&
        ["booking_not_found", "booking_ambiguous"].includes(error.code)
      ) {
        throw new WanderlogValidationError(
          "No unique booking matches. Read the full itinerary and select #N within the requested booking kind.",
        );
      }
      throw error;
    }
  }
  if (/^#\d+$/.test(booking)) {
    let index = 0;
    for (const [sectionIndex, section] of trip.itinerary.sections.entries()) {
      for (const [blockIndex, block] of section.blocks.entries()) {
        if (block.type === "flight" && ++index === Number(booking.slice(1)))
          return { sectionIndex, blockIndex, block, label: blockLabel(block) };
      }
    }
    throw new WanderlogValidationError("No flight at that index.");
  }
  if (!/^(?!\d{2})[a-z0-9]{2}\s*\d{1,4}(?:\s+[a-z]{3}\s*(?:->|→|-)\s*[a-z]{3})?$/i.test(booking))
    throw new WanderlogValidationError(
      "Use a flight code, a code with its route (XY123 DEN-SEA), or #N.",
    );
  const result = resolveFlightRef(trip, booking);
  if (result.kind !== "unique" || result.match.block.type !== "flight")
    throw new WanderlogValidationError(
      "No unique flight matches. Check the route or use #N from the full trip.",
    );
  return { ...result.match, label: blockLabel(result.match.block) };
}

export async function removeBooking(ctx: AppContext, input: Args): Promise<ToolResult> {
  try {
    const parsed = z.object(removeBookingInputSchema).safeParse(input);
    if (!parsed.success)
      throw new WanderlogValidationError("Specify the trip, booking kind and booking reference.");
    const args = parsed.data;
    // An earlier queued deletion can shift every subsequent #N reference.
    const initial = (await ctx.tripCache.getEntry(args.trip_key)).snapshot;
    const expected = requireBookingBlockId(selectBooking(initial, args).block.id);
    if (findBlocksById(initial, expected).length !== 1)
      throw new WanderlogValidationError("The booking cannot be uniquely identified.");
    const text = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const { sectionIndex, blockIndex, block, label } = selectBooking(trip, args);
      const id = requireBookingBlockId(block.id);
      if (id !== expected || findBlocksById(trip, id).length !== 1)
        throw new WanderlogValidationError(
          "The booking selection changed. Read the trip before retrying. Nothing removed.",
        );
      const linked = trip.itinerary.budget?.expenses?.filter((e) => e.blockId === id).length ?? 0;
      const saved = await submit(
        [{ p: ["itinerary", "sections", sectionIndex, "blocks", blockIndex], ld: block }],
        { refreshOnVersionChange: true },
      );
      if (findBlocksById(saved, id).length)
        throw new WanderlogError(
          "Could not verify removal. Inspect the trip before retrying.",
          "write_saved_unverified",
        );
      return (
        `Removed ${label} from the itinerary. Provider reservation unchanged.` +
        (linked ? ` Kept ${linked} related expense(s) in the budget.` : "")
      );
    });
    return { content: [{ type: "text" as const, text }] };
  } catch (error) {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text:
            error instanceof WanderlogError
              ? error.toUserMessage()
              : "Could not verify removal. Check the trip before retrying.",
        },
      ],
    };
  }
}

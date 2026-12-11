// Ported from ajivatthamaka/wanderlog-mcp commit ee69ae2 (MIT, same copyright holder).
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import { isBookingPlaceBlock, resolveBookingRef } from "../resolvers/booking-ref.js";
import {
  changedFields,
  findBookingBlocksById,
  findBookingWriteTarget,
  patchObject,
  requireBookingBlockId,
  setField,
} from "./bookings-shared.js";
import { isValidDate, submitOp } from "./shared.js";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD");

export const updateHotelInputSchema = {
  trip_key: z.string().min(1).describe("The trip containing the hotel."),
  hotel: z
    .string()
    .describe(
      "Exact hotel place name (ignoring case and extra whitespace), 1-based hotel index in the full, unfiltered trip listing (e.g. #2), or id:<id>. A bare number can also match a name.",
    ),
  check_in: date.optional().describe("New check-in date, YYYY-MM-DD."),
  check_out: date.optional().describe("New check-out date, YYYY-MM-DD."),
  confirmation_number: z
    .string()
    .optional()
    .describe("Booking confirmation number. Empty string clears it."),
  traveler_names: z
    .array(z.string())
    .optional()
    .describe("Ordered guest names. An empty list clears them."),
};

export const updateHotelDescription = `
Updates an existing hotel booking selected by exact hotel name, 1-based index, or id:<id>.
Count hotels in listing order across the full, unfiltered wanderlog_get_trip view because a day-filtered view
can omit earlier bookings. Ambiguity and not-found errors list every hotel with its index where available.
Hotels hidden from the trip listing require a usable id:<id> and have no index.
Supply at least one edit to the check-in or check-out date, confirmation number, or guest list.
Only supplied fields change.
Check-out must be after check-in when both dates are known.
`.trim();

type Args = z.infer<z.ZodObject<typeof updateHotelInputSchema>>;
type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

function errorResult(err: unknown): ToolResult {
  const msg =
    err instanceof WanderlogError
      ? err.toUserMessage()
      : `Unexpected error: ${(err as Error).message}`;
  return { content: [{ type: "text", text: msg }], isError: true };
}

export async function updateHotel(ctx: AppContext, args: Args): Promise<ToolResult> {
  try {
    const { trip_key, hotel, check_in, check_out, confirmation_number, traveler_names } = args;
    const editsDates = check_in !== undefined || check_out !== undefined;
    const fields = {
      checkIn: check_in,
      checkOut: check_out,
      confirmationNumber: confirmation_number === "" ? null : confirmation_number,
      travelerNames: traveler_names,
    };
    if (Object.values(fields).every((value) => value === undefined)) {
      throw new WanderlogValidationError(
        "Provide at least one edit field (check_in, check_out, confirmation_number, or traveler_names).",
      );
    }

    for (const [label, value] of [
      ["check_in", check_in],
      ["check_out", check_out],
    ] as const) {
      if (value !== undefined && !isValidDate(value)) {
        throw new WanderlogValidationError(`Invalid ${label}: "${value}". Use YYYY-MM-DD.`);
      }
    }

    const text = await submitOp(ctx, trip_key, async (entry, submit) => {
      const blockId = requireBookingBlockId(
        resolveBookingRef(entry.snapshot, hotel, "hotel").block.id,
      );
      const target = findBookingWriteTarget(entry.snapshot, blockId);
      if (!target || !isBookingPlaceBlock(target.block))
        throw new WanderlogError("Hotel booking moved or was removed", "stale_target");
      const { sectionIndex, blockIndex, block } = target;
      const name = block.place?.name || `Hotel id:${blockId}`;

      if (editsDates) {
        const checkIn = check_in ?? block.hotel?.checkIn;
        const checkOut = check_out ?? block.hotel?.checkOut;
        if (checkIn && checkOut && checkOut <= checkIn) {
          throw new WanderlogValidationError(
            `check_out (${checkOut}) must be after check_in (${checkIn}).`,
          );
        }
      }

      const base = ["itinerary", "sections", sectionIndex, "blocks", blockIndex];
      const ops =
        block.hotel == null
          ? [
              setField([...base, "hotel"], block.hotel, {
                checkIn: null,
                checkOut: null,
                travelerNames: [],
                confirmationNumber: null,
                ...Object.fromEntries(changedFields(block.hotel, fields)),
              }),
            ]
          : patchObject(base, "hotel", block.hotel, fields);
      if (ops.length === 0) return `${name} already has those details. No changes made.`;

      const snapshot = await submit(ops, { refreshOnVersionChange: true });
      const [match, duplicate] = findBookingBlocksById(snapshot, blockId);
      const current = duplicate ? undefined : match?.block;
      if (editsDates && current && isBookingPlaceBlock(current)) {
        const { checkIn, checkOut } = current.hotel ?? {};
        if (checkIn && checkOut && checkOut <= checkIn) {
          throw new WanderlogError(
            `The hotel booking now has conflicting dates. Check-out (${checkOut}) must be after check-in (${checkIn}).`,
            "conflicting_dates",
          );
        }
      }
      if (
        !current ||
        !isBookingPlaceBlock(current) ||
        changedFields(current.hotel, fields).length > 0
      ) {
        ctx.tripCache.invalidate(trip_key);
        throw new WanderlogError("Hotel booking write could not be verified", "stale_target");
      }
      return `Updated hotel ${current.place?.name || `id:${blockId}`}.`;
    });
    return { content: [{ type: "text", text }] };
  } catch (err) {
    return errorResult(err);
  }
}

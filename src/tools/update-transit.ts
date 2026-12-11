// Ported from ajivatthamaka/wanderlog-mcp commit ee69ae2 (MIT, same copyright holder).
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import { resolveBookingRef } from "../resolvers/booking-ref.js";
import { isTransitBlock, type TransitEndpoint } from "../types.js";
import {
  changedFields,
  findBookingBlocksById,
  findBookingWriteTarget,
  patchObject,
  requireBookingBlockId,
  setField,
} from "./bookings-shared.js";
import { isValidDate, resolveEndpointPlace, submitOp, validateChronology } from "./shared.js";

const TIME_REGEX = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD");
const time = z.string().regex(TIME_REGEX, "must be HH:mm (00:00–23:59)");

export const updateTransitInputSchema = {
  trip_key: z.string().min(1).describe("The trip containing the leg."),
  transit: z
    .string()
    .describe(
      "Exact departure or arrival station name or exact route (e.g. 'Taipei -> Banqiao'), ignoring case and extra whitespace. Also accepts a 1-based transit index in the full, unfiltered trip listing (e.g. #2) or id:<id>. A bare number can also match a station name.",
    ),
  carrier: z.string().min(1).optional().describe("New operator name."),
  from: z.string().min(1).optional().describe("New departure station, resolved near the trip."),
  to: z.string().min(1).optional().describe("New arrival station, resolved near the trip."),
  depart_date: date.optional(),
  depart_time: time.optional(),
  arrive_date: date.optional(),
  arrive_time: time.optional(),
  confirmation_number: z.string().optional().describe("Booking reference. Empty string clears it."),
  allow_local_time_reversal: z
    .boolean()
    .optional()
    .describe("Allow local arrival to precede departure by up to 26 hours due to time zones."),
};

export const updateTransitDescription = `
Updates an existing ferry, bus, or train leg selected by exact station name, exact route
(departure -> arrival), 1-based index, or id:<id>. Count transit legs in listing order across the full,
unfiltered wanderlog_get_trip view because a day-filtered view can omit earlier bookings.
Ambiguity and not-found errors list every transit leg with its index.
Supply at least one edit to the operator, stations, schedule, or booking
reference. Only supplied fields change. Use the actual arrival date for overnight trips.
Check the returned station names against the intended route.
`.trim();

type Args = z.infer<z.ZodObject<typeof updateTransitInputSchema>>;
type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };
type Schedule = Pick<TransitEndpoint, "date" | "time">;

function storedSchedule(endpoint: TransitEndpoint | null | undefined): Schedule {
  return { date: endpoint?.date || undefined, time: endpoint?.time || undefined };
}

function errorResult(err: unknown): ToolResult {
  const msg =
    err instanceof WanderlogError
      ? err.toUserMessage()
      : `Unexpected error: ${(err as Error).message}`;
  return { content: [{ type: "text", text: msg }], isError: true };
}

function validateSchedule(depart: Schedule, arrive: Schedule, allowReversal = false): void {
  if (!allowReversal && depart.date && depart.time && arrive.date && arrive.time) {
    validateChronology("depart", depart.date, depart.time, "arrive", arrive.date, arrive.time);
    return;
  }

  for (const [label, endpoint] of [
    ["depart", depart],
    ["arrive", arrive],
  ] as const) {
    if (endpoint.date !== undefined && !isValidDate(endpoint.date)) {
      throw new WanderlogValidationError(
        `Invalid ${label}_date: "${endpoint.date}". Use YYYY-MM-DD.`,
      );
    }
    if (endpoint.time !== undefined && !TIME_REGEX.test(endpoint.time)) {
      throw new WanderlogValidationError(
        `Invalid ${label}_time: "${endpoint.time}". Use HH:mm (00:00–23:59).`,
      );
    }
  }
  if (!depart.date || !arrive.date) return;
  if (allowReversal) {
    // Missing clocks bound what can be inferred from the dates alone.
    const earliestDeparture = Date.parse(`${depart.date}T${depart.time ?? "00:00"}Z`);
    const latestArrival = Date.parse(`${arrive.date}T${arrive.time ?? "23:59"}Z`);
    if (earliestDeparture - latestArrival > 26 * 60 * 60 * 1000) {
      throw new WanderlogValidationError(
        "Local arrival cannot precede departure by more than 26 hours.",
      );
    }
  } else if (arrive.date < depart.date) {
    throw new WanderlogValidationError(
      `arrive_date (${arrive.date}) must be on or after depart_date (${depart.date}).`,
    );
  }
}

export async function updateTransit(ctx: AppContext, args: Args): Promise<ToolResult> {
  try {
    const { trip_key, transit, from, to, carrier, confirmation_number, allow_local_time_reversal } =
      args;
    const { depart_date, depart_time, arrive_date, arrive_time } = args;
    const editsSchedule = [depart_date, depart_time, arrive_date, arrive_time].some(
      (value) => value !== undefined,
    );
    if (
      !editsSchedule &&
      [from, to, carrier, confirmation_number].every((value) => value === undefined)
    ) {
      throw new WanderlogValidationError(
        "Provide at least one edit field (carrier, from, to, depart_date, depart_time, arrive_date, arrive_time, or confirmation_number).",
      );
    }

    let fromPlace;
    let toPlace;
    let pinnedId: number | undefined;
    if (from !== undefined || to !== undefined) {
      const { snapshot, geos } = await ctx.tripCache.getEntry(trip_key);
      pinnedId = requireBookingBlockId(resolveBookingRef(snapshot, transit, "transit").block.id);
      findBookingWriteTarget(snapshot, pinnedId);
      [fromPlace, toPlace] = await Promise.all([
        from === undefined ? undefined : resolveEndpointPlace(ctx, snapshot, geos, from),
        to === undefined ? undefined : resolveEndpointPlace(ctx, snapshot, geos, to),
      ]);
    }

    const depart = { place: fromPlace, date: depart_date, time: depart_time };
    const arrive = { place: toPlace, date: arrive_date, time: arrive_time };
    const clearCode = confirmation_number === "";
    const fields = { carrier, confirmationNumber: clearCode ? undefined : confirmation_number };

    const text = await submitOp(ctx, trip_key, async (entry, submit) => {
      const blockId =
        pinnedId ??
        requireBookingBlockId(resolveBookingRef(entry.snapshot, transit, "transit").block.id);
      const target = findBookingWriteTarget(entry.snapshot, blockId);
      if (!target || !isTransitBlock(target.block))
        throw new WanderlogError("Transit booking moved or was removed", "stale_target");
      const { sectionIndex, blockIndex, block } = target;

      if (editsSchedule) {
        const storedDepart = storedSchedule(block.depart);
        const storedArrive = storedSchedule(block.arrive);
        validateSchedule(
          {
            date: depart_date ?? storedDepart.date,
            time: depart_time ?? storedDepart.time,
          },
          {
            date: arrive_date ?? storedArrive.date,
            time: arrive_time ?? storedArrive.time,
          },
          allow_local_time_reversal,
        );
      }

      const base = ["itinerary", "sections", sectionIndex, "blocks", blockIndex];
      const ops = [
        ...patchObject(base, "depart", block.depart, depart),
        ...patchObject(base, "arrive", block.arrive, arrive),
        ...changedFields(block, fields).map(([key, value]) =>
          setField([...base, key], block[key as keyof typeof fields], value),
        ),
      ];
      if (clearCode && block.confirmationNumber !== undefined) {
        ops.push({ p: [...base, "confirmationNumber"], od: block.confirmationNumber });
      }

      let updated = block;
      if (ops.length > 0) {
        const snapshot = await submit(ops, { refreshOnVersionChange: true });
        const [match, duplicate] = findBookingBlocksById(snapshot, blockId);
        const current = duplicate ? undefined : match?.block;
        if (editsSchedule && current && isTransitBlock(current)) {
          try {
            validateSchedule(
              storedSchedule(current.depart),
              storedSchedule(current.arrive),
              allow_local_time_reversal,
            );
          } catch (err) {
            if (!(err instanceof WanderlogValidationError)) throw err;
            throw new WanderlogError(
              "The transit booking now has conflicting dates or times.",
              "conflicting_dates",
              err.message,
            );
          }
        }
        if (
          !current ||
          !isTransitBlock(current) ||
          changedFields(current, fields).length > 0 ||
          changedFields(current.depart, depart).length > 0 ||
          changedFields(current.arrive, arrive).length > 0 ||
          (clearCode && "confirmationNumber" in current)
        ) {
          ctx.tripCache.invalidate(trip_key);
          throw new WanderlogError("Transit booking write could not be verified", "stale_target");
        }
        updated = current;
      }

      const route = `${updated.depart?.place?.name ?? "Unknown departure"} → ${updated.arrive?.place?.name ?? "Unknown arrival"}`;
      return ops.length > 0
        ? `Updated ${updated.type} (${route}).`
        : `That ${updated.type} (${route}) already has those details. No changes made.`;
    });
    return { content: [{ type: "text", text }] };
  } catch (err) {
    return errorResult(err);
  }
}

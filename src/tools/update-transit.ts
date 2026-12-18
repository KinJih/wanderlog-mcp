// Ported from ajivatthamaka/wanderlog-mcp commit ee69ae2 (MIT, same copyright holder).
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import { resolveBookingRef } from "../resolvers/booking-ref.js";
import { isRentalCarBlock, isTransitBlock, type Block, type TransitEndpoint } from "../types.js";
import {
  changedFields,
  findBlocksById,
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
  const msg = err instanceof WanderlogError ? err.toUserMessage() : `Could not update the booking.`;
  return { content: [{ type: "text", text: msg }], isError: true };
}

function validateSchedule(
  depart: Schedule,
  arrive: Schedule,
  allowReversal = false,
  rental = false,
): void {
  const start = rental ? "pickup" : "depart";
  const end = rental ? "dropoff" : "arrive";
  if (!allowReversal && depart.date && depart.time && arrive.date && arrive.time) {
    validateChronology(start, depart.date, depart.time, end, arrive.date, arrive.time);
    return;
  }

  for (const [label, endpoint] of [
    [start, depart],
    [end, arrive],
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
      `${end}_date (${arrive.date}) must be on or after ${start}_date (${depart.date}).`,
    );
  }
}

export const updateCarRentalInputSchema = {
  trip_key: updateTransitInputSchema.trip_key,
  rental: z
    .string()
    .trim()
    .min(1)
    .describe(
      "Exact pickup or drop-off name, route (A -> B), #index among rental cars in the full trip, or id:<id>.",
    ),
  pickup_location: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("New pickup location, resolved near the trip."),
  dropoff_location: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("New drop-off location, resolved near the trip."),
  pickup_date: date.optional(),
  pickup_time: time.optional(),
  dropoff_date: date.optional(),
  dropoff_time: time.optional(),
  confirmation_number: updateTransitInputSchema.confirmation_number,
};
export const updateCarRentalDescription =
  "Edit the pickup, drop-off or confirmation number of a rental car in the itinerary. Does not change the reservation with the rental company. Check resolved location names.";
type RentalArgs = z.infer<z.ZodObject<typeof updateCarRentalInputSchema>>;

export function updateCarRental(ctx: AppContext, args: RentalArgs) {
  return updateLeg(ctx, "rentalCar", args.rental, {
    trip_key: args.trip_key,
    from: args.pickup_location,
    to: args.dropoff_location,
    depart_date: args.pickup_date,
    depart_time: args.pickup_time,
    arrive_date: args.dropoff_date,
    arrive_time: args.dropoff_time,
    confirmation_number: args.confirmation_number,
  });
}

export function updateTransit(ctx: AppContext, args: Args) {
  return updateLeg(ctx, "transit", args.transit, args);
}

type LegKind = "transit" | "rentalCar";

// Share schedule validation and verification, but patch the original endpoint keys.
function readLeg(block: Block, kind: LegKind) {
  if (kind === "transit" && isTransitBlock(block)) return block;
  if (kind === "rentalCar" && isRentalCarBlock(block))
    return { ...block, depart: block.pickUp, arrive: block.dropOff, carrier: undefined };
  return undefined;
}

async function updateLeg(
  ctx: AppContext,
  kind: LegKind,
  ref: string,
  args: Omit<Args, "transit">,
): Promise<ToolResult> {
  const rental = kind === "rentalCar";
  const label = rental ? "Rental car" : "Transit booking";
  try {
    const { trip_key, from, to, carrier, confirmation_number, allow_local_time_reversal } = args;
    const { depart_date, depart_time, arrive_date, arrive_time } = args;
    const editsSchedule = [depart_date, depart_time, arrive_date, arrive_time].some(
      (value) => value !== undefined,
    );
    if (
      !editsSchedule &&
      [from, to, carrier, confirmation_number].every((value) => value === undefined)
    ) {
      throw new WanderlogValidationError(
        rental
          ? "Provide at least one pickup, drop-off or confirmation number edit."
          : "Provide at least one edit field (carrier, from, to, depart_date, depart_time, arrive_date, arrive_time, or confirmation_number).",
      );
    }

    let fromPlace;
    let toPlace;
    let pinnedId: number | undefined;
    if (from !== undefined || to !== undefined) {
      const { snapshot, geos } = await ctx.tripCache.getEntry(trip_key);
      pinnedId = requireBookingBlockId(resolveBookingRef(snapshot, ref, kind).block.id);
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
        pinnedId ?? requireBookingBlockId(resolveBookingRef(entry.snapshot, ref, kind).block.id);
      const target = findBookingWriteTarget(entry.snapshot, blockId);
      const block = target && readLeg(target.block, kind);
      if (!target || !block)
        throw new WanderlogError(`${label} moved or was removed`, "stale_target");
      const { sectionIndex, blockIndex } = target;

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
          rental,
        );
      }

      const base = ["itinerary", "sections", sectionIndex, "blocks", blockIndex];
      const ops = [
        ...patchObject(base, rental ? "pickUp" : "depart", block.depart, depart),
        ...patchObject(base, rental ? "dropOff" : "arrive", block.arrive, arrive),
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
        const [match, duplicate] = findBlocksById(snapshot, blockId);
        const current = !duplicate && match ? readLeg(match.block, kind) : undefined;
        if (editsSchedule && current) {
          try {
            validateSchedule(
              storedSchedule(current.depart),
              storedSchedule(current.arrive),
              allow_local_time_reversal,
              rental,
            );
          } catch (err) {
            if (!(err instanceof WanderlogValidationError)) throw err;
            throw new WanderlogError(
              `The ${label.toLowerCase()} now has conflicting dates or times.`,
              "conflicting_dates",
              err.message,
            );
          }
        }
        if (
          !current ||
          changedFields(current, fields).length > 0 ||
          changedFields(current.depart, depart).length > 0 ||
          changedFields(current.arrive, arrive).length > 0 ||
          (clearCode && "confirmationNumber" in current)
        ) {
          ctx.tripCache.invalidate(trip_key);
          throw new WanderlogError(`${label} write could not be verified`, "stale_target");
        }
        updated = current;
      }

      const route = `${updated.depart?.place?.name ?? "Unknown departure"} → ${updated.arrive?.place?.name ?? "Unknown arrival"}`;
      return ops.length > 0
        ? `Updated ${rental ? "rental car" : updated.type} (${route}).`
        : `That ${rental ? "rental car" : updated.type} (${route}) already has those details. No changes made.`;
    });
    return { content: [{ type: "text", text }] };
  } catch (err) {
    return errorResult(err);
  }
}

import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import {
  resolvePlaceRef,
  type PlaceRefMatch,
  type PlaceRefResult,
} from "../resolvers/place-ref.js";
import type { AirportEndpoint, FlightBlock, Geo, PlaceData, TripPlan } from "../types.js";
import { isPlaceBlock } from "../types.js";
import {
  assertBlockAtPath,
  buildFlightBlock,
  findBlockById,
  findTripCenter,
  isValidDate,
  requireUserId,
  sectionInsertOp,
  submitOp,
} from "./shared.js";

const TIME_REGEX = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const FLIGHT_CODE_REGEX = /^([A-Za-z0-9]{2})\s*(\d{1,4})\b(.*)$/;
const IATA_AIRPORT_REGEX = /^[A-Za-z]{3}$/;
const FLIGHT_KEYWORDS = new Set(["the flight", "flight", "my flight"]);
const AIRPORT_PLACE_TYPES = new Set([
  "airport",
  "international_airport",
  "civilian_passenger_airport",
]);

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

function flightCode(block: FlightBlock): string {
  const airline = block.flightInfo?.airline?.iata ?? "";
  const number = block.flightInfo?.number != null ? `${block.flightInfo.number}` : "";
  return `${airline}${number}`.replace(/\s+/g, "").toUpperCase();
}

function flightLabel(block: FlightBlock): string {
  const airline = block.flightInfo?.airline?.iata ?? block.flightInfo?.airline?.name ?? "";
  const number = block.flightInfo?.number != null ? `${block.flightInfo.number}` : "";
  return [airline, number].filter(Boolean).join(" ").trim() || "Flight";
}

function flightRoute(block: FlightBlock): string {
  const from = block.depart?.airport?.iata ?? block.depart?.airport?.name ?? "?";
  const to = block.arrive?.airport?.iata ?? block.arrive?.airport?.name ?? "?";
  const when = [block.depart?.date, block.depart?.time].filter(Boolean).join(" ");
  return `${from} → ${to}${when ? ` · ${when}` : ""}`;
}

function allFlights(trip: TripPlan): PlaceRefMatch[] {
  const matches: PlaceRefMatch[] = [];
  trip.itinerary.sections.forEach((section, sectionIndex) => {
    section.blocks.forEach((block, blockIndex) => {
      if (block.type === "flight") matches.push({ sectionIndex, blockIndex, section, block });
    });
  });
  return matches;
}

function parseFlightCode(
  text: string,
): { code: string; number: number; airline: string; rest: string } | null {
  const m = FLIGHT_CODE_REGEX.exec(text.trim());
  if (!m) return null;
  const airline = m[1]!.toUpperCase();
  const number = Number(m[2]);
  return { code: `${airline}${number}`, number, airline, rest: m[3] ?? "" };
}

/**
 * Multi-leg itineraries reuse one flight number for every leg, so a code alone
 * can be ambiguous; airport codes after it ("XY123 DEN-SEA") pick the leg.
 */
export function resolveFlightRef(trip: TripPlan, ref: string): PlaceRefResult {
  const flights = allFlights(trip);
  const normalized = ref.trim().toLowerCase();

  if (FLIGHT_KEYWORDS.has(normalized)) {
    if (flights.length === 1) return { kind: "unique", match: flights[0]! };
    if (flights.length > 1) return { kind: "ambiguous", candidates: flights };
    return { kind: "none" };
  }

  const parsed = parseFlightCode(ref);
  if (parsed) {
    const byCode = flights.filter((m) => flightCode(m.block as FlightBlock) === parsed.code);
    if (byCode.length > 0) {
      const airports = parsed.rest.toUpperCase().match(/\b[A-Z]{3}\b/g) ?? [];
      const byRoute = byCode.filter((m) => {
        const block = m.block as FlightBlock;
        const route = [block.depart?.airport?.iata, block.arrive?.airport?.iata];
        return airports.every((code) => route.includes(code));
      });
      if (byRoute.length === 1) return { kind: "unique", match: byRoute[0]! };
      return { kind: "ambiguous", candidates: byRoute.length > 0 ? byRoute : byCode };
    }
  }

  return resolvePlaceRef(trip, ref);
}

function describeCandidates(ref: string, candidates: PlaceRefMatch[]): string {
  const lines = candidates.map((c, i) => {
    const label =
      c.block.type === "flight"
        ? `${flightLabel(c.block as FlightBlock)} · ${flightRoute(c.block as FlightBlock)}`
        : isPlaceBlock(c.block)
          ? c.block.place.name
          : `${c.block.type} block`;
    return `  ${i + 1}. ${label} (${c.section.heading || c.section.type})`;
  });
  return `Multiple blocks match "${ref}":\n${lines.join("\n")}\n\nRetry with the flight code plus its route (e.g. "XY123 DEN-SEA").`;
}

function errorResult(err: unknown): ToolResult {
  const msg =
    err instanceof WanderlogError
      ? err.toUserMessage()
      : `Unexpected error: ${(err as Error).message}`;
  return { content: [{ type: "text", text: msg }], isError: true };
}

// ---------------------------------------------------------------------------
// wanderlog_get_block_json
// ---------------------------------------------------------------------------

const RAW_ID_KEYS = new Set(["id", "place_id", "reference", "photo_reference", "userId"]);

function withoutRawIds(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutRawIds);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !RAW_ID_KEYS.has(key))
        .map(([key, v]) => [key, withoutRawIds(v)]),
    );
  }
  return value;
}

export const getBlockJsonInputSchema = {
  trip_key: z.string().min(1).describe("The trip containing the block."),
  ref: z
    .string()
    .min(1)
    .describe(
      "Reference to the block: a flight code such as 'EX456' (add the route, e.g. 'XY123 DEN-SEA', when legs share a number), a role keyword such as 'the flight' or 'the hotel', or any place reference accepted by wanderlog_remove_place.",
    ),
};

export const getBlockJsonDescription = `
Returns the stored JSON of one itinerary block (flight, hotel, place, transit, …), with
internal IDs removed. Read-only. Use it to inspect fields that wanderlog_get_trip does not
display, such as a flight's arrival time, airports and confirmation details.
`.trim();

export async function getBlockJson(
  ctx: AppContext,
  args: { trip_key: string; ref: string },
): Promise<ToolResult> {
  try {
    const trip = await ctx.tripCache.get(args.trip_key);
    const resolved = resolveFlightRef(trip, args.ref);
    if (resolved.kind === "none") {
      throw new WanderlogError(`No block matching "${args.ref}" found`, "place_ref_not_found");
    }
    if (resolved.kind === "ambiguous") {
      return {
        content: [{ type: "text", text: describeCandidates(args.ref, resolved.candidates) }],
      };
    }
    const { block, section } = resolved.match;
    const header = `${block.type} block in section "${section.heading || section.type}":`;
    return {
      content: [
        { type: "text", text: `${header}\n${JSON.stringify(withoutRawIds(block), null, 2)}` },
      ],
    };
  } catch (err) {
    return errorResult(err);
  }
}

// ---------------------------------------------------------------------------
// wanderlog_add_flight
// ---------------------------------------------------------------------------

const dateField = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD");
const timeField = z.string().regex(TIME_REGEX, "must be HH:mm (00:00–23:59)");
const localTimeOverride = z
  .boolean()
  .optional()
  .describe(
    "Set to true only when time zones make the local arrival date and time the same as or earlier than departure. Local arrival can precede departure by at most 26 hours. For overnight travel, supply the actual arrival date.",
  );

// Treat local timestamps as wall clocks on a single scale. If a stored clock
// is missing or unreadable, use the end of the range most favorable to the flight.
function localTimestamp(date: string, time: string | undefined, fallback: string): number {
  const timestamp = Date.parse(`${date}T${time ?? fallback}Z`);
  return Number.isNaN(timestamp) ? Date.parse(`${date}T${fallback}Z`) : timestamp;
}

function validateFlightOrder(
  depart: Pick<AirportEndpoint, "date" | "time">,
  arrive: Pick<AirportEndpoint, "date" | "time">,
  allowLocalTimeReversal = false,
): void {
  if (!depart.date || !arrive.date) return;
  // UTC-12 to UTC+14 spans 26 hours.
  const earliestDeparture = localTimestamp(depart.date, depart.time, "00:00");
  const latestArrival = localTimestamp(arrive.date, arrive.time, "23:59");
  if (earliestDeparture - latestArrival > 26 * 60 * 60 * 1000) {
    throw new WanderlogValidationError(
      "Local arrival cannot precede departure by more than 26 hours. Check the flight dates and times.",
    );
  }
  if (allowLocalTimeReversal) return;
  if (
    arrive.date < depart.date ||
    (arrive.date === depart.date && depart.time && arrive.time && arrive.time <= depart.time)
  ) {
    throw new WanderlogValidationError(
      "Arrival must follow departure. For an overnight flight, use the actual arrive_date. If time zones explain the local times, set allow_local_time_reversal: true.",
    );
  }
}

const airportField = z.string().regex(IATA_AIRPORT_REGEX, "must be a 3-letter IATA airport code");

export const addFlightInputSchema = {
  trip_key: z.string().min(1).describe("The trip to add the flight to."),
  flight: z
    .string()
    .regex(/^\s*[A-Za-z0-9]{2}\s*\d{1,4}\s*$/, "must be an airline code plus number, e.g. 'XY123'")
    .describe(
      "Flight code: 2-character IATA airline code plus flight number, e.g. 'XY123' or 'ZZ 789'.",
    ),
  airline_name: z
    .string()
    .min(1)
    .describe("Airline name as it should be shown, e.g. 'Example Air'."),
  airline_icao: z
    .string()
    .regex(/^[A-Za-z]{3}$/, "must be a 3-letter ICAO airline code")
    .optional()
    .describe("Optional 3-letter ICAO airline code, e.g. 'EXA'."),
  from_airport: airportField.describe("Departure airport IATA code, e.g. 'DEN'."),
  to_airport: airportField.describe("Arrival airport IATA code, e.g. 'SEA'."),
  from_airport_search: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional search text for the departure airport's map pin when '<code> airport' finds the wrong place, e.g. 'Felipe Ángeles International Airport'.",
    ),
  to_airport_search: z
    .string()
    .min(1)
    .optional()
    .describe("Optional search text for the arrival airport's map pin; see from_airport_search."),
  allow_local_time_reversal: localTimeOverride,
  depart_date: dateField.describe("Departure date, YYYY-MM-DD."),
  depart_time: timeField.describe("Departure time, HH:mm (24h)."),
  arrive_date: dateField.describe("Arrival date, YYYY-MM-DD."),
  arrive_time: timeField.describe("Arrival time, HH:mm (24h)."),
  confirmation_number: z.string().optional().describe("Booking/confirmation number (optional)."),
  notes: z.string().optional().describe("Free-text notes shown on the flight (optional)."),
};

export const addFlightDescription = `
Adds a flight to the trip's "Flights" section. Each airport is given by its IATA code and is
pinned on the map via a Google Places search for "<code> airport" (override with
from_airport_search / to_airport_search). Times are stored exactly as given, with no time-zone
conversion. Use the actual arrival date for overnight flights. If local arrival is the same as
or earlier than departure due to time zones, set allow_local_time_reversal: true. Add one call per
leg; legs that share a flight number are told apart later by route, e.g. "XY123 DEN-SEA".

Returns the resolved airports so they can be checked.
`.trim();

type AddFlightArgs = {
  trip_key: string;
  flight: string;
  airline_name: string;
  airline_icao?: string;
  from_airport: string;
  to_airport: string;
  from_airport_search?: string;
  to_airport_search?: string;
  allow_local_time_reversal?: boolean;
  depart_date: string;
  depart_time: string;
  arrive_date: string;
  arrive_time: string;
  confirmation_number?: string;
  notes?: string;
};

function cityOf(place: PlaceData): string {
  const components = place.address_components ?? [];
  const pick = (type: string) => components.find((c) => c.types.includes(type))?.long_name;
  return pick("locality") ?? pick("administrative_area_level_1") ?? "";
}

async function resolveAirport(
  ctx: AppContext,
  trip: TripPlan,
  geos: Geo[] | undefined,
  iata: string,
  search: string | undefined,
): Promise<NonNullable<AirportEndpoint["airport"]>> {
  const center = findTripCenter(trip, geos);
  if (!center) {
    throw new WanderlogValidationError(
      `Cannot look up airport ${iata} in "${trip.title}" because no location anchor is available`,
      "This trip has no associated geo and no existing places.",
    );
  }
  const query = search ?? `${iata} airport`;
  const predictions = await ctx.rest.searchPlacesAutocomplete({
    input: query,
    sessionToken: crypto.randomUUID(),
    location: { latitude: center.lat, longitude: center.lng },
    radius: 15000,
  });
  const prediction =
    predictions.find((p) => p.types?.some((t) => AIRPORT_PLACE_TYPES.has(t))) ?? predictions[0];
  if (!prediction) {
    throw new WanderlogError(
      `No airport found for "${query}"`,
      "place_not_found",
      "Retry with the airport's full name in from_airport_search / to_airport_search.",
    );
  }
  const googlePlace = await ctx.rest.getPlaceDetails(prediction.place_id);
  return { iata, name: googlePlace.name, cityName: cityOf(googlePlace), googlePlace };
}

export async function addFlight(ctx: AppContext, args: AddFlightArgs): Promise<ToolResult> {
  try {
    const parsed = parseFlightCode(args.flight);
    if (!parsed || parsed.rest.trim() !== "") {
      throw new WanderlogValidationError(
        `Invalid flight code: "${args.flight}". Use e.g. "XY123".`,
      );
    }
    for (const [label, value] of [
      ["depart_date", args.depart_date],
      ["arrive_date", args.arrive_date],
    ] as const) {
      if (!isValidDate(value)) throw new WanderlogValidationError(`Invalid ${label}: "${value}".`);
    }
    for (const [label, value] of [
      ["depart_time", args.depart_time],
      ["arrive_time", args.arrive_time],
    ] as const) {
      if (!TIME_REGEX.test(value))
        throw new WanderlogValidationError(`Invalid ${label}: "${value}".`);
    }
    validateFlightOrder(
      { date: args.depart_date, time: args.depart_time },
      { date: args.arrive_date, time: args.arrive_time },
      args.allow_local_time_reversal,
    );

    const userId = requireUserId(ctx);
    const fromIata = args.from_airport.toUpperCase();
    const toIata = args.to_airport.toUpperCase();
    const entry = await ctx.tripCache.getEntry(args.trip_key);
    const [fromAirport, toAirport] = await Promise.all([
      resolveAirport(ctx, entry.snapshot, entry.geos, fromIata, args.from_airport_search),
      resolveAirport(ctx, entry.snapshot, entry.geos, toIata, args.to_airport_search),
    ]);

    const tripTitle = await submitOp(ctx, args.trip_key, async (lockedEntry, submit) => {
      const duplicate = allFlights(lockedEntry.snapshot).find((m) => {
        const block = m.block as FlightBlock;
        return (
          flightCode(block) === parsed.code &&
          block.depart?.airport?.iata === fromIata &&
          block.depart?.date === args.depart_date
        );
      });
      if (duplicate) {
        throw new WanderlogValidationError(
          `${parsed.airline} ${parsed.number} from ${fromIata} on ${args.depart_date} is already in the trip.`,
          "Use wanderlog_edit_flight to change its times instead.",
        );
      }
      const block = buildFlightBlock(userId, {
        airline: {
          iata: parsed.airline,
          name: args.airline_name,
          icao: args.airline_icao?.toUpperCase(),
        },
        number: parsed.number,
        depart: { date: args.depart_date, time: args.depart_time, airport: fromAirport },
        arrive: { date: args.arrive_date, time: args.arrive_time, airport: toAirport },
        confirmationNumber: args.confirmation_number,
        notes: args.notes,
      });
      await submit([sectionInsertOp(lockedEntry.snapshot, "flights", block)]);
      return lockedEntry.snapshot.title;
    });

    const text =
      `Added ${args.airline_name} ${parsed.airline} ${parsed.number} to "${tripTitle}" · ` +
      `${fromIata} (${fromAirport.name}) ${args.depart_date} ${args.depart_time} → ` +
      `${toIata} (${toAirport.name}) ${args.arrive_date} ${args.arrive_time}.`;
    return { content: [{ type: "text", text }] };
  } catch (err) {
    return errorResult(err);
  }
}

// ---------------------------------------------------------------------------
// wanderlog_edit_flight
// ---------------------------------------------------------------------------

export const editFlightInputSchema = {
  trip_key: z.string().min(1).describe("The trip containing the flight."),
  flight: z
    .string()
    .min(1)
    .describe(
      "The flight to edit: its code (e.g. 'EX456' or 'EX 456'), plus its route when legs share a number (e.g. 'XY123 SEA-BOS'), or 'the flight' if the trip has only one.",
    ),
  allow_local_time_reversal: localTimeOverride,
  depart_date: dateField.optional().describe("New departure date, YYYY-MM-DD."),
  depart_time: timeField.optional().describe("New departure time, HH:mm (24h)."),
  arrive_date: dateField.optional().describe("New arrival date, YYYY-MM-DD."),
  arrive_time: timeField.optional().describe("New arrival time, HH:mm (24h)."),
};

export const editFlightDescription = `
Changes the departure and/or arrival date and time of an existing flight block, in place.
Only the fields provided are changed; airline, flight number, airports and booking details
are preserved. Use the actual arrival date for overnight flights. If time zones make local arrival
the same as or earlier than departure, set allow_local_time_reversal: true.
`.trim();

type EditFlightArgs = {
  trip_key: string;
  flight: string;
  allow_local_time_reversal?: boolean;
  depart_date?: string;
  depart_time?: string;
  arrive_date?: string;
  arrive_time?: string;
};

type Endpoint = "depart" | "arrive";

export async function editFlight(ctx: AppContext, args: EditFlightArgs): Promise<ToolResult> {
  try {
    const changes: Array<{ endpoint: Endpoint; field: "date" | "time"; value: string }> = [];
    for (const [endpoint, field, value] of [
      ["depart", "date", args.depart_date],
      ["depart", "time", args.depart_time],
      ["arrive", "date", args.arrive_date],
      ["arrive", "time", args.arrive_time],
    ] as Array<[Endpoint, "date" | "time", string | undefined]>) {
      if (value === undefined) continue;
      if (field === "date" && !isValidDate(value)) {
        throw new WanderlogValidationError(`Invalid ${endpoint}_date: "${value}".`);
      }
      if (field === "time" && !TIME_REGEX.test(value)) {
        throw new WanderlogValidationError(`Invalid ${endpoint}_time: "${value}".`);
      }
      changes.push({ endpoint, field, value });
    }
    if (changes.length === 0) {
      throw new WanderlogValidationError(
        "Provide at least one of depart_date, depart_time, arrive_date, arrive_time.",
      );
    }

    const result = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const resolved = resolveFlightRef(entry.snapshot, args.flight);
      if (resolved.kind === "none") {
        throw new WanderlogError(
          `No flight matching "${args.flight}" found`,
          "place_ref_not_found",
        );
      }
      if (resolved.kind === "ambiguous") {
        return {
          response: {
            content: [
              { type: "text" as const, text: describeCandidates(args.flight, resolved.candidates) },
            ],
          },
        };
      }
      if (resolved.match.block.type !== "flight") {
        throw new WanderlogValidationError(`"${args.flight}" is not a flight block.`);
      }

      const blockId = resolved.match.block.id;
      const current = findBlockById(entry.snapshot, blockId);
      if (!current) throw new WanderlogError("Flight moved or was removed", "stale_target");
      const block = assertBlockAtPath(
        entry.snapshot,
        current.sectionIndex,
        current.blockIndex,
        blockId,
      ) as FlightBlock & Record<string, unknown>;
      validateFlightOrder(
        {
          date: args.depart_date ?? block.depart?.date,
          time: args.depart_time ?? block.depart?.time,
        },
        {
          date: args.arrive_date ?? block.arrive?.date,
          time: args.arrive_time ?? block.arrive?.time,
        },
        args.allow_local_time_reversal,
      );
      const blockPath = [
        "itinerary",
        "sections",
        current.sectionIndex,
        "blocks",
        current.blockIndex,
      ];

      const ops: Json0Op[] = [];
      for (const endpoint of ["depart", "arrive"] as Endpoint[]) {
        const mine = changes.filter((c) => c.endpoint === endpoint);
        if (mine.length === 0) continue;
        const existing = block[endpoint] as Record<string, unknown> | undefined;
        if (!existing || typeof existing !== "object") {
          const obj: Record<string, string> = {};
          for (const c of mine) obj[c.field] = c.value;
          ops.push({ p: [...blockPath, endpoint], oi: obj });
          continue;
        }
        for (const c of mine) {
          const op: Json0Op = { p: [...blockPath, endpoint, c.field], oi: c.value };
          if (c.field in existing) op.od = existing[c.field] as string | null;
          ops.push(op);
        }
      }
      await submit(ops);

      const updated = findBlockById(entry.snapshot, blockId)?.block as FlightBlock | undefined;
      if (!updated)
        throw new WanderlogError("Updated flight could not be verified", "stale_target");
      for (const c of changes) {
        if ((updated[c.endpoint] as Record<string, unknown> | undefined)?.[c.field] !== c.value) {
          throw new WanderlogError("Updated flight fields could not be verified", "stale_target");
        }
      }
      const fmt = (e?: { date?: string; time?: string }) =>
        [e?.date, e?.time].filter(Boolean).join(" ") || "(unset)";
      return {
        text: `Updated ${flightLabel(updated)} in "${entry.snapshot.title}": departs ${fmt(updated.depart)}, arrives ${fmt(updated.arrive)}.`,
      };
    });
    if ("response" in result && result.response) return result.response;
    return { content: [{ type: "text", text: (result as { text: string }).text }] };
  } catch (err) {
    return errorResult(err);
  }
}

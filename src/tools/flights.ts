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
import {
  changedFields,
  findBookingWriteTarget,
  patchObject,
  requireBookingBlockId,
  setField,
} from "./bookings-shared.js";
import { deltaPlainText } from "../rich-text.js";
import { isPlaceBlock } from "../types.js";
import {
  buildNoteDelta,
  buildNoteReplaceDelta,
  normalizeNote,
  buildFlightBlock,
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

function iata(code?: string) {
  return code?.trim().toUpperCase();
}

function flightCode(block: FlightBlock): string {
  const airline = block.flightInfo?.airline?.iata ?? "";
  const number = block.flightInfo?.number != null ? `${block.flightInfo.number}` : "";
  return `${airline}${number.trim().replace(/^0+(?=\d)/, "")}`.replace(/\s+/g, "").toUpperCase();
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
        const route = [iata(block.depart?.airport?.iata), iata(block.arrive?.airport?.iata)];
        if (airports.length === 1 && /^\s*(from|to)\s/i.test(parsed.rest)) {
          return route[/^\s*from/i.test(parsed.rest) ? 0 : 1] === airports[0];
        }
        if (airports.length === 2) return route[0] === airports[0] && route[1] === airports[1];
        return airports.every((code) => route.includes(code));
      });
      if (byRoute.length === 1) return { kind: "unique", match: byRoute[0]! };
      return byRoute.length ? { kind: "ambiguous", candidates: byRoute } : { kind: "none" };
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
    predictions.find((p) => p.types?.some((t) => AIRPORT_PLACE_TYPES.has(t))) ??
    predictions.find((p) => !p.types?.length);
  if (!prediction) {
    throw new WanderlogError(
      `No airport found for "${query}"`,
      "place_not_found",
      "Retry with the airport's full name in from_airport_search / to_airport_search.",
    );
  }
  const googlePlace = await ctx.rest.getPlaceDetails(prediction.place_id);
  if (googlePlace.types?.length && !googlePlace.types.some((type) => AIRPORT_PLACE_TYPES.has(type)))
    throw new WanderlogValidationError(
      "The selected location is not an airport. Search by full airport name.",
    );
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
          iata(block.depart?.airport?.iata) === fromIata &&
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
  new_flight: addFlightInputSchema.flight
    .optional()
    .describe("Replacement code, e.g. XY456. Include airline_name when changing carriers."),
  airline_name: z.string().trim().min(1).optional(),
  airline_icao: addFlightInputSchema.airline_icao,
  from_airport: addFlightInputSchema.from_airport.optional(),
  to_airport: addFlightInputSchema.to_airport.optional(),
  from_airport_search: addFlightInputSchema.from_airport_search,
  to_airport_search: addFlightInputSchema.to_airport_search,
  confirmation_number: z
    .string()
    .optional()
    .describe("New confirmation number. An empty string clears it."),
  traveler_names: z
    .array(z.string().trim().min(1))
    .optional()
    .describe("Replace all traveler names. An empty array clears them."),
  notes: z
    .string()
    .optional()
    .describe("Replace the flight note with Markdown. An empty string clears it."),
  allow_local_time_reversal: localTimeOverride,
  depart_date: dateField.optional().describe("New departure date, YYYY-MM-DD."),
  depart_time: timeField.optional().describe("New departure time, HH:mm (24h)."),
  arrive_date: dateField.optional().describe("New arrival date, YYYY-MM-DD."),
  arrive_time: timeField.optional().describe("New arrival time, HH:mm (24h)."),
};

export const editFlightDescription = `
Edit one itinerary flight in place. Select it with its current code and route, then provide only
the changes. Use new_flight for a new code. Changing carriers requires airline_name and clears
the previous ICAO code unless replaced. Airport edits look up new map pins. Check the returned
airport names. Use the actual arrival date for overnight trips and allow_local_time_reversal
when local clocks reverse. This only edits Wanderlog and does not change an airline reservation.
`.trim();

type EditFlightArgs = z.infer<z.ZodObject<typeof editFlightInputSchema>>;
type Airport = NonNullable<AirportEndpoint["airport"]>;

function flightPatch(block: FlightBlock, args: EditFlightArgs, from?: Airport, to?: Airport) {
  const info = block.flightInfo;
  const code = args.new_flight ? parseFlightCode(args.new_flight) : undefined;
  const carrierChanged = code && code.airline !== iata(info?.airline?.iata);
  if (carrierChanged && !args.airline_name)
    throw new WanderlogValidationError("Supply airline_name when changing the carrier.");
  const airline = { ...info?.airline };
  if (code) airline.iata = code.airline;
  if (args.airline_name) airline.name = airline.localizedName = args.airline_name;
  if (args.airline_icao) airline.icao = args.airline_icao.toUpperCase();
  else if (carrierChanged) delete airline.icao;
  const flightInfo = {
    number: code?.number,
    airline: code || args.airline_name || args.airline_icao ? airline : undefined,
  };
  const depart = {
    date: args.depart_date,
    time: args.depart_time,
    airport: from ? { ...block.depart?.airport, ...from } : undefined,
  };
  const arrive = {
    date: args.arrive_date,
    time: args.arrive_time,
    airport: to ? { ...block.arrive?.airport, ...to } : undefined,
  };
  const booking = {
    confirmationNumber: args.confirmation_number,
    travelerNames: args.traveler_names,
  };
  return { flightInfo, depart, arrive, booking };
}

export async function editFlight(ctx: AppContext, input: EditFlightArgs): Promise<ToolResult> {
  try {
    const parsed = z.object(editFlightInputSchema).safeParse(input);
    if (!parsed.success) throw new WanderlogValidationError(parsed.error.issues[0]!.message);
    const args = parsed.data;
    const {
      trip_key,
      flight,
      allow_local_time_reversal,
      from_airport_search,
      to_airport_search,
      ...updates
    } = args;
    if (!Object.values(updates).some((v) => v !== undefined))
      throw new WanderlogValidationError("Provide at least one flight field to change.");
    if ((from_airport_search && !args.from_airport) || (to_airport_search && !args.to_airport))
      throw new WanderlogValidationError(
        "Include the corresponding airport code with each airport search.",
      );
    for (const date of [args.depart_date, args.arrive_date]) {
      if (date && !isValidDate(date)) throw new WanderlogValidationError("Invalid flight date.");
    }
    const initial = await ctx.tripCache.getEntry(trip_key);
    const selected = resolveFlightRef(initial.snapshot, flight);
    if (selected.kind === "none")
      throw new WanderlogError(`No flight matching "${flight}" found`, "place_ref_not_found");
    if (selected.kind === "ambiguous")
      return { content: [{ type: "text", text: describeCandidates(flight, selected.candidates) }] };
    if (selected.match.block.type !== "flight")
      throw new WanderlogValidationError("Choose a flight block.");
    const id = requireBookingBlockId(selected.match.block.id);
    const [from, to] = await Promise.all([
      args.from_airport
        ? resolveAirport(
            ctx,
            initial.snapshot,
            initial.geos,
            args.from_airport.toUpperCase(),
            from_airport_search,
          )
        : undefined,
      args.to_airport
        ? resolveAirport(
            ctx,
            initial.snapshot,
            initial.geos,
            args.to_airport.toUpperCase(),
            to_airport_search,
          )
        : undefined,
    ]);
    const text = await submitOp(ctx, trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const resolved = resolveFlightRef(trip, flight);
      const current = findBookingWriteTarget(trip, id);
      if (
        resolved.kind !== "unique" ||
        resolved.match.block.id !== id ||
        current?.block.type !== "flight"
      )
        throw new WanderlogError(
          "Flight selection changed. Read the trip and retry.",
          "stale_target",
        );
      const block = current.block as FlightBlock;
      const patch = flightPatch(block, args, from, to);
      if (args.depart_date || args.depart_time || args.arrive_date || args.arrive_time)
        validateFlightOrder(
          {
            date: args.depart_date ?? block.depart?.date,
            time: args.depart_time ?? block.depart?.time,
          },
          {
            date: args.arrive_date ?? block.arrive?.date,
            time: args.arrive_time ?? block.arrive?.time,
          },
          allow_local_time_reversal,
        );
      const departure = from ?? block.depart?.airport;
      const arrival = to ?? block.arrive?.airport;
      const origin = iata(departure?.iata);
      const pin = departure?.googlePlace?.place_id;
      if (
        (from || to) &&
        (origin === iata(arrival?.iata) || (pin && pin === arrival?.googlePlace?.place_id))
      )
        throw new WanderlogValidationError("Choose different departure and arrival airports.");
      const date = args.depart_date ?? block.depart?.date;
      const code = args.new_flight ? parseFlightCode(args.new_flight)!.code : flightCode(block);
      if (
        (args.new_flight || from || args.depart_date) &&
        origin &&
        date &&
        code &&
        allFlights(trip).some((m) => {
          const other = m.block as FlightBlock;
          return (
            other.id !== id &&
            flightCode(other) === code &&
            iata(other.depart?.airport?.iata) === origin &&
            other.depart?.date === date
          );
        })
      )
        throw new WanderlogValidationError(
          "This flight from that airport on that date is already in the trip.",
        );

      const path = ["itinerary", "sections", current.sectionIndex, "blocks", current.blockIndex];
      const ops: Json0Op[] = [];
      for (const key of ["flightInfo", "depart", "arrive"] as const)
        ops.push(...patchObject(path, key, block[key], patch[key]));
      for (const [key, value] of changedFields(block, patch.booking))
        ops.push(setField([...path, key], block[key as keyof FlightBlock], value));
      if (args.notes !== undefined) {
        if (block.text?.ops?.some((op) => typeof op.insert !== "string"))
          throw new WanderlogValidationError(
            "This flight note contains embedded content. Edit it in Wanderlog.",
          );
        const p = [...path, "text"];
        if (!block.text) ops.push(setField(p, block.text, buildNoteDelta(args.notes)));
        else {
          const o = buildNoteReplaceDelta(block.text, args.notes);
          if (o.length) ops.push({ p, t: "rich-text", o });
        }
      }
      if (!ops.length) return "Flight details already match. No changes made.";
      const saved = await submit(ops, { refreshOnVersionChange: true });
      const updated = findBookingWriteTarget(saved, id)?.block as FlightBlock | undefined;
      if (
        !updated ||
        updated.type !== "flight" ||
        changedFields(updated, patch.booking).length ||
        (["flightInfo", "depart", "arrive"] as const).some(
          (key) => changedFields(updated[key], patch[key]).length,
        ) ||
        (args.notes !== undefined &&
          normalizeNote(deltaPlainText(updated.text)) !==
            normalizeNote(deltaPlainText(buildNoteDelta(args.notes))))
      )
        throw new WanderlogError(
          "Flight changes could not be verified. Read the trip before retrying.",
          "stale_target",
        );
      const fmt = (e?: AirportEndpoint) =>
        [e?.airport?.iata, e?.airport?.name, e?.date, e?.time].filter(Boolean).join(" ") ||
        "(unset)";
      return `Updated ${flightLabel(updated)} in "${saved.title}": departs ${fmt(updated.depart)}, arrives ${fmt(updated.arrive)}.`;
    });
    return { content: [{ type: "text", text }] };
  } catch (err) {
    return errorResult(err);
  }
}

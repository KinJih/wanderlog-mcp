// Adapted from ajivatthamaka/wanderlog-mcp commit ee69ae2 (MIT).
import { WanderlogError } from "../errors.js";
import type { PlaceBlock, TransitBlock, TripPlan } from "../types.js";
import { isPlaceBlock, isTransitBlock } from "../types.js";

type BookingKind = "transit" | "hotel";
type BookingMatch = {
  sectionIndex: number;
  blockIndex: number;
  block: PlaceBlock | TransitBlock;
  label: string;
};

type BookingCandidate = BookingMatch & {
  date: string;
  names: string[];
  route?: { from: string; to: string };
};

function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ");
}

function describe(block: PlaceBlock | TransitBlock): Omit<BookingCandidate, keyof BookingMatch> & {
  label: string;
} {
  if (block.type === "place") {
    const { checkIn, checkOut } = block.hotel ?? {};
    const range = [checkIn, checkOut].filter(Boolean).join(" -> ");
    return {
      label: `hotel ${block.place.name} (${range || "date unavailable"})`,
      date: checkIn || checkOut || "",
      names: [normalize(block.place.name)],
    };
  }

  const departure = block.depart?.place?.name ?? "";
  const arrival = block.arrive?.place?.name ?? "";
  const from = normalize(departure);
  const to = normalize(arrival);
  const date = block.depart?.date || block.arrive?.date || "";
  const time = block.depart?.date ? block.depart.time : block.arrive?.time;
  const when = [date, date ? time : undefined].filter(Boolean).join(" ");
  const service = [block.type, block.carrier].filter(Boolean).join(" ");
  return {
    label: `${service} ${departure || "?"} -> ${arrival || "?"} (${when || "date unavailable"})`,
    date,
    names: [from, to],
    route: from && to ? { from, to } : undefined,
  };
}

function listBookings(trip: TripPlan, kind: BookingKind) {
  const bookings: BookingCandidate[] = [];
  trip.itinerary.sections.forEach((section, sectionIndex) => {
    section.blocks.forEach((block, blockIndex) => {
      const transit = kind === "transit" && isTransitBlock(block);
      const hotel =
        kind === "hotel" && isPlaceBlock(block) && (section.type === "hotels" || !!block.hotel);
      if (transit || hotel) bookings.push({ sectionIndex, blockIndex, block, ...describe(block) });
    });
  });
  // Stable sort preserves document order for bookings on the same date.
  return bookings
    .sort((a, b) => Number(!a.date) - Number(!b.date) || a.date.localeCompare(b.date))
    .map((booking, index) => ({ ...booking, index: index + 1 }));
}

function formatBookings(bookings: ReturnType<typeof listBookings>): string {
  return (
    bookings.map(({ index, label, block }) => `  ${index}. ${label} [id:${block.id}]`).join("\n") ||
    "  (none)"
  );
}

function matchesRoute(ref: string, route: BookingCandidate["route"]): boolean {
  if (!route || !ref.startsWith(route.from) || !ref.endsWith(route.to)) return false;
  const arrow = ref.slice(route.from.length, ref.length - route.to.length).trim();
  return arrow === "->" || arrow === "→";
}

export function resolveBookingRef(trip: TripPlan, ref: string, kind: BookingKind): BookingMatch {
  const normalized = normalize(ref);
  const bookings = listBookings(trip, kind);
  const kindLabel = kind === "transit" ? "transit booking" : "hotel";
  const index = /^#?(\d+)$/.exec(normalized);
  const id = /^id:(-?\d+)$/.exec(normalized);
  const candidates = bookings.filter((booking) => {
    if (index) return booking.index === Number(index[1]);
    if (id) return Number.isSafeInteger(Number(id[1])) && booking.block.id === Number(id[1]);
    return (
      !!normalized &&
      (booking.names.includes(normalized) || matchesRoute(normalized, booking.route))
    );
  });

  if (candidates.length === 1) return candidates[0]!;
  if (candidates.length > 1) {
    throw new WanderlogError(
      `"${ref}" matches ${candidates.length} ${kindLabel}s. Use the list index or id:<id>.\n${formatBookings(candidates)}`,
      "booking_ambiguous",
    );
  }

  const message = normalized
    ? `No ${kindLabel} matches "${ref}" in "${trip.title}".`
    : `Enter a non-blank ${kindLabel} reference.`;
  throw new WanderlogError(
    `${message}\nExisting ${kindLabel}s\n${formatBookings(bookings)}`,
    "booking_not_found",
  );
}

// Adapted from ajivatthamaka/wanderlog-mcp commit ee69ae2 (MIT).
import { WanderlogError } from "../errors.js";
import { formatBlockLine } from "../formatters/trip-summary.js";
import type { Block, PlaceBlock, RentalCarBlock, TransitBlock, TripPlan } from "../types.js";
import { isRentalCarBlock, isTransitBlock } from "../types.js";

type BookingKind = "transit" | "hotel" | "rentalCar";
type BookingPlaceBlock = Omit<PlaceBlock, "place"> & { place?: { name?: string } | null };
type BookingMatch = {
  sectionIndex: number;
  blockIndex: number;
  block: BookingPlaceBlock | TransitBlock | RentalCarBlock;
  label: string;
};

type BookingCandidate = BookingMatch & {
  index?: number;
  names: string[];
  route?: { from: string; to: string };
};

export function isBookingPlaceBlock(block: Block): block is BookingPlaceBlock {
  return block.type === "place";
}

function normalize(text: string): string {
  return text.toLowerCase().trim().replace(/\s+/g, " ");
}

function describe(
  block: BookingMatch["block"],
): Pick<BookingCandidate, "label" | "names" | "route"> {
  if (block.type === "place") {
    const name = block.place?.name ?? "";
    const { checkIn, checkOut } = block.hotel ?? {};
    const range = [checkIn, checkOut].filter(Boolean).join(" -> ");
    return {
      label: `hotel ${name || "(unnamed)"} (${range || "date unavailable"})`,
      names: [normalize(name)],
    };
  }

  const { depart, arrive, service } =
    block.type === "rentalCar"
      ? { depart: block.pickUp, arrive: block.dropOff, service: "rental car" }
      : {
          depart: block.depart,
          arrive: block.arrive,
          service: [block.type, block.carrier].filter(Boolean).join(" "),
        };
  const departure = depart?.place?.name ?? "";
  const arrival = arrive?.place?.name ?? "";
  const from = normalize(departure);
  const to = normalize(arrival);
  const date = depart?.date || arrive?.date || "";
  const time = depart?.date ? depart.time : arrive?.time;
  const when = [date, date ? time : undefined].filter(Boolean).join(" ");
  return {
    label: `${service} ${JSON.stringify(departure || "?")} -> ${JSON.stringify(arrival || "?")} (${when || "date unavailable"})`,
    names: [from, to],
    route: from && to ? { from, to } : undefined,
  };
}

export function listBookings(trip: TripPlan, kind: BookingKind) {
  const bookings: Array<Omit<BookingMatch, "label"> & { index?: number }> = [];
  let visibleCount = 0;
  trip.itinerary.sections.forEach((section, sectionIndex) => {
    section.blocks?.forEach((block, blockIndex) => {
      const transit = kind === "transit" && isTransitBlock(block);
      const hotel =
        kind === "hotel" &&
        isBookingPlaceBlock(block) &&
        (section.type === "hotels" || !!block.hotel);
      const car = kind === "rentalCar" && isRentalCarBlock(block);
      if (transit || hotel || car) {
        const index = formatBlockLine(block, "concise") ? ++visibleCount : undefined;
        bookings.push({ sectionIndex, blockIndex, block, index });
      }
    });
  });
  return bookings;
}

function formatBookings(trip: TripPlan, bookings: BookingCandidate[]): string {
  const idCounts = new Map<number, number>();
  for (const section of trip.itinerary.sections) {
    for (const { id } of section.blocks ?? []) {
      idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
    }
  }
  return (
    bookings
      .map(({ index, label, block }) => {
        const { id } = block;
        let idLabel = "[no usable id]";
        if (Number.isSafeInteger(id)) {
          idLabel = (idCounts.get(id) ?? 0) > 1 ? "[duplicate id]" : `[id:${id}]`;
        }
        return `  ${index === undefined ? "" : `${index}. `}${label} ${idLabel}`;
      })
      .join("\n") || "  (none)"
  );
}

function matchesRoute(ref: string, route: BookingCandidate["route"]): boolean {
  if (!route || !ref.startsWith(route.from) || !ref.endsWith(route.to)) return false;
  const arrow = ref.slice(route.from.length, ref.length - route.to.length).trim();
  return arrow === "->" || arrow === "→";
}

export function resolveBookingRef(trip: TripPlan, ref: string, kind: BookingKind): BookingMatch {
  const trimmed = ref.trim();
  const normalized = normalize(trimmed);
  const bookings = listBookings(trip, kind).map((booking) => ({
    ...booking,
    ...describe(booking.block),
  }));
  const kindLabel =
    kind === "transit" ? "transit booking" : kind === "rentalCar" ? "rental car" : "hotel";
  const index = /^(#?)(\d+)$/.exec(trimmed);
  const idRef = /^id:(-?\d+)$/i.exec(trimmed);
  const id = Number(idRef?.[1]);
  const candidates = bookings.filter((booking) => {
    if (idRef) return Number.isSafeInteger(id) && booking.block.id === id;
    if (booking.index === undefined) return false;
    if (index && booking.index === Number(index[2])) return true;
    if (index?.[1] === "#") return false;
    return (
      !!normalized &&
      (booking.names.includes(normalized) || matchesRoute(normalized, booking.route))
    );
  });

  if (candidates.length === 1) return candidates[0]!;
  if (candidates.length > 1) {
    throw new WanderlogError(
      `"${ref}" matches ${candidates.length} ${kindLabel}s. Use #<index> or id:<id>.\nExisting ${kindLabel}s\n${formatBookings(trip, bookings)}`,
      "booking_ambiguous",
    );
  }

  const message = normalized
    ? `No ${kindLabel} matches "${ref}" in "${trip.title}".`
    : `Enter a non-blank ${kindLabel} reference.`;
  throw new WanderlogError(
    `${message}\nExisting ${kindLabel}s\n${formatBookings(trip, bookings)}`,
    "booking_not_found",
  );
}

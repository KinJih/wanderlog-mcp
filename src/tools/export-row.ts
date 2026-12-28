import { createHash } from "node:crypto";
import { WanderlogValidationError } from "../errors.js";
import { deltaPlainText } from "../rich-text.js";
import {
  isChecklistBlock,
  isPlaceBlock,
  isRentalCarBlock,
  isTransitBlock,
  type Block,
  type FlightBlock,
  type NoteBlock,
  type QuillDelta,
  type TripPlan,
} from "../types.js";
import { isValidDate, localClockMinutes } from "./shared.js";

export type ExportRow = {
  uid: string;
  kind: string;
  title: string;
  startDate?: string;
  endDate?: string;
  startTime?: string;
  endTime?: string;
  address: string;
  notes: string;
  section: string;
};

type Details = Omit<ExportRow, "uid" | "section">;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function notes(delta?: QuillDelta): string {
  return Array.isArray(delta?.ops) ? deltaPlainText(delta.ops.filter(Boolean)).trimEnd() : "";
}

function date(value: unknown): string | undefined {
  const raw = text(value);
  const candidate =
    localClockMinutes(raw) !== undefined && raw.includes("T") ? raw.slice(0, 10) : raw;
  return isValidDate(candidate) ? candidate : undefined;
}

function clock(value?: string): string | undefined {
  const minutes = localClockMinutes(value);
  if (minutes === undefined) return;
  const hours = String(Math.floor(minutes / 60)).padStart(2, "0");
  return hours + ":" + String(minutes % 60).padStart(2, "0");
}

function nextDate(day: string): string | undefined {
  const next = new Date(Date.parse(day) + 86_400_000).toISOString().split("T")[0]!;
  return isValidDate(next) ? next : undefined;
}

const route = (from: string, to: string) => [from, to].filter(Boolean).join(" → ");

function describeBlock(block: Block, day?: string): Details | undefined {
  if (isPlaceBlock(block)) {
    const title = text(block.place.name) || "Place";
    const address = text(block.place.formatted_address);
    const content = notes(block.text);
    if (block.hotel)
      return {
        kind: "hotel",
        title,
        address,
        notes: content,
        startDate: date(block.hotel.checkIn),
        endDate: date(block.hotel.checkOut),
      };
    const startTime = clock(block.startTime);
    const endTime = clock(block.endTime);
    const startDate = (startTime ? date(block.startTime) : undefined) ?? day;
    let endDate = endTime ? date(block.endTime) : undefined;
    if (!endDate && startDate && endTime) {
      endDate = startTime && endTime < startTime ? nextDate(startDate) : startDate;
    }
    return {
      kind: "place",
      title,
      address,
      notes: content,
      startDate,
      endDate,
      startTime,
      endTime,
    };
  }
  if (block.type === "flight") {
    const { depart, arrive, flightInfo, text: content } = block as FlightBlock;
    const flightNumber = flightInfo?.number;
    const code =
      text(flightInfo?.airline?.iata) +
      (typeof flightNumber === "number" ? String(flightNumber) : text(flightNumber));
    return {
      kind: "flight",
      title:
        [
          code || text(flightInfo?.airline?.name),
          route(
            text(depart?.airport?.iata) || text(depart?.airport?.name),
            text(arrive?.airport?.iata) || text(arrive?.airport?.name),
          ),
        ]
          .filter(Boolean)
          .join(" · ") || "Flight",
      startDate: date(depart?.date) ?? date(depart?.time) ?? day,
      endDate: date(arrive?.date) ?? date(arrive?.time),
      startTime: clock(depart?.time),
      endTime: clock(arrive?.time),
      address: route(
        text(depart?.airport?.googlePlace?.formatted_address),
        text(arrive?.airport?.googlePlace?.formatted_address),
      ),
      notes: notes(content),
    };
  }
  if (isTransitBlock(block) || isRentalCarBlock(block)) {
    const rental = isRentalCarBlock(block);
    const from = rental ? block.pickUp : block.depart;
    const to = rental ? block.dropOff : block.arrive;
    return {
      kind: block.type,
      title: [
        rental ? "Rental car" : text(block.carrier) || block.type,
        route(text(from?.place?.name), text(to?.place?.name)),
      ]
        .filter(Boolean)
        .join(" · "),
      startDate: date(from?.date) ?? date(from?.time) ?? day,
      endDate: date(to?.date) ?? date(to?.time),
      startTime: clock(from?.time),
      endTime: clock(to?.time),
      address: route(text(from?.place?.formatted_address), text(to?.place?.formatted_address)),
      notes: notes(block.text),
    };
  }
  if (block.type === "note")
    return {
      kind: "note",
      title: "Note",
      startDate: day,
      address: "",
      notes: notes((block as NoteBlock).text),
    };
  if (isChecklistBlock(block) && Array.isArray(block.items))
    return {
      kind: "checklist",
      title: text(block.title) || "Checklist",
      startDate: day,
      address: "",
      notes: block.items
        .map((item) => (item.checked ? "[x] " : "[ ] ") + notes(item.text))
        .join("\n"),
    };
}

function inRange(row: Details, start?: string, end?: string) {
  if (!start && !end) return true;
  const first = row.startDate ?? row.endDate;
  if (!first) return false;
  const last = row.endDate ?? first;
  const lower = first < last ? first : last;
  const upper = first < last ? last : first;
  const exclusiveEnd = first < last && (row.kind === "hotel" || row.endTime === "00:00");
  if (start && (exclusiveEnd ? upper <= start : upper < start)) return false;
  return !end || lower <= end;
}

function uid(tripId: number, ...identity: unknown[]) {
  return createHash("sha256")
    .update(JSON.stringify([tripId, ...identity]))
    .digest("hex");
}

export function exportRows(trip: TripPlan, start?: string, end?: string): ExportRow[] {
  if (
    (start !== undefined && !isValidDate(start)) ||
    (end !== undefined && !isValidDate(end)) ||
    (start && end && start > end)
  )
    throw new WanderlogValidationError("Choose a valid date range in YYYY-MM-DD format.");

  const blockCounts = new Map<number, number>();
  const sectionCounts = new Map<number, number>();
  for (const section of trip.itinerary.sections) {
    sectionCounts.set(section.id, (sectionCounts.get(section.id) ?? 0) + 1);
    for (const block of section.blocks)
      blockCounts.set(block.id, (blockCounts.get(block.id) ?? 0) + 1);
  }

  const rows: ExportRow[] = [];
  for (const [sectionIndex, section] of trip.itinerary.sections.entries()) {
    const day = date(section.date);
    const heading = text(section.heading) || day || "Unscheduled";
    const sectionNotes = notes(section.text);
    if (sectionNotes) {
      const row = {
        kind: "note",
        title: heading,
        startDate: day,
        address: "",
        notes: sectionNotes,
      };
      if (inRange(row, start, end))
        rows.push({
          ...row,
          section: heading,
          uid:
            sectionCounts.get(section.id) === 1 && Number.isSafeInteger(section.id)
              ? uid(trip.id, "section", section.id)
              : uid(trip.id, "section", section.id, sectionIndex),
        });
    }
    for (const [index, block] of section.blocks.entries()) {
      const row = describeBlock(block, day);
      if (!row || !inRange(row, start, end)) continue;
      const uniqueBlock = blockCounts.get(block.id) === 1 && Number.isSafeInteger(block.id);
      rows.push({
        ...row,
        section: heading,
        uid: uniqueBlock
          ? uid(trip.id, "block", block.id)
          : uid(trip.id, "block", block.id, section.id, sectionIndex, index),
      });
    }
  }
  return rows;
}

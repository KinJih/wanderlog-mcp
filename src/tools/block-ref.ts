import { WanderlogValidationError } from "../errors.js";
import { resolvePlaceRef, type PlaceRefMatch } from "../resolvers/place-ref.js";
import type { Block, NoteBlock, Section, TripPlan } from "../types.js";
import { isPlaceBlock, isTransitBlock } from "../types.js";
import { extractPlainText } from "./remove-note.js";

// Notes have no name, so a free-text reference can't tell "Walk to the museum"
// (a note) from "museum" (a place). The prefix keeps place references unchanged.
const NOTE_REF_REGEX = /^note\s*:\s*([\s\S]+)$/i;

export const NOTE_REF_HINT =
  'To refer to a note, write "note:" followed by part of its text, e.g. "note: Walk to the museum".';

export function parseNoteRef(ref: string): string | null {
  const match = NOTE_REF_REGEX.exec(ref.trim());
  return match ? match[1]!.trim() : null;
}

function notePreview(block: NoteBlock): string {
  const flat = extractPlainText(block).replace(/\s+/g, " ").trim();
  return flat.length > 50 ? `${flat.slice(0, 47)}…` : flat;
}

export function blockLabel(block: Block): string {
  if (isPlaceBlock(block)) return block.place.name;
  if (block.type === "note") return `note "${notePreview(block as NoteBlock)}"`;
  if (block.type === "flight") {
    const flightInfo = "flightInfo" in block ? block.flightInfo : undefined;
    const airline = flightInfo?.airline?.iata;
    const number = flightInfo?.number;
    return airline || number ? `${airline ?? ""}${number ?? ""} flight` : "flight";
  }
  if (isTransitBlock(block)) {
    return block.carrier ? `${block.carrier} ${block.type}` : block.type;
  }
  if (block.type === "rentalCar") return "rental car";
  return `${block.type} block`;
}

export function sectionLabel(section: Section): string {
  if (section.mode === "dayPlan" && section.date) return `day ${section.date}`;
  return `"${section.heading || section.type}"`;
}

function noteCandidates(trip: TripPlan, query: string): PlaceRefMatch[] {
  const needle = query.toLowerCase();
  const matches: PlaceRefMatch[] = [];
  trip.itinerary.sections.forEach((section, sectionIndex) => {
    section.blocks.forEach((block, blockIndex) => {
      if (block.type !== "note") return;
      if (
        extractPlainText(block as NoteBlock)
          .toLowerCase()
          .includes(needle)
      ) {
        matches.push({ sectionIndex, blockIndex, section, block });
      }
    });
  });
  return matches;
}

/**
 * All blocks a place/reservation reference or a "note: …" reference could
 * mean. `sectionId` narrows note matches only: place references keep the
 * resolver's own ordinal and day-filter semantics.
 */
export function findBlockCandidates(
  trip: TripPlan,
  ref: string,
  sectionId?: number,
): PlaceRefMatch[] {
  const noteQuery = parseNoteRef(ref);
  if (noteQuery !== null) {
    const notes = noteCandidates(trip, noteQuery);
    if (sectionId === undefined) return notes;
    return notes.filter((candidate) => candidate.section.id === sectionId);
  }
  const resolved = resolvePlaceRef(trip, ref, { checkOrdinalNames: true, allCandidates: true });
  if (resolved.kind === "unique") return [resolved.match];
  if (resolved.kind === "ambiguous") return resolved.candidates;
  return [];
}

export function pickUniqueBlock(
  trip: TripPlan,
  ref: string,
  label: string,
  candidates: PlaceRefMatch[],
): PlaceRefMatch {
  const isNote = parseNoteRef(ref) !== null;
  if (candidates.length === 0) {
    throw new WanderlogValidationError(
      `No itinerary block matching "${ref}" was found in "${trip.title}".`,
      isNote
        ? "Use wanderlog_get_trip to read the note's exact wording, then retry with part of it."
        : `Use wanderlog_get_trip to inspect the current itinerary, then retry with a more specific name or role. ${NOTE_REF_HINT}`,
    );
  }
  if (candidates.length > 1) {
    const lines = candidates
      .slice(0, 10)
      .map(
        (candidate, index) =>
          `  ${index + 1}. ${blockLabel(candidate.block)} — ${sectionLabel(candidate.section)}`,
      )
      .join("\n");
    throw new WanderlogValidationError(
      `The ${label} reference "${ref}" is ambiguous:\n${lines}`,
      isNote
        ? "Retry with a longer part of the note's text."
        : `Retry with an ordinal prefix such as "1st ${ref}" or add a day filter.`,
    );
  }
  return candidates[0]!;
}

export type Placement = { position?: number; before?: string; after?: string };

export function countPlacements(placement: Placement): number {
  return [placement.position, placement.before, placement.after].filter((v) => v !== undefined)
    .length;
}

/** Index for a new block at a 1-based position; `count + 1` appends. */
export function positionIndex(position: number, count: number, label: string): number {
  if (position > count + 1) {
    throw new WanderlogValidationError(
      `Position ${position} is outside ${label}, which has ${count} blocks.`,
      `Use a position from 1 to ${count + 1} (${count + 1} appends).`,
    );
  }
  return position - 1;
}

/**
 * Where a new block goes relative to an anchor block. With `scope`, the anchor
 * must be in that section; without it, the anchor's own section is used.
 */
export function resolveAnchor(
  trip: TripPlan,
  ref: string,
  relation: "before" | "after",
  scope?: { sectionId: number; label: string },
): { anchor: PlaceRefMatch; index: number } {
  const candidates = findBlockCandidates(trip, ref);
  const inScope = scope
    ? candidates.filter((candidate) => candidate.section.id === scope.sectionId)
    : candidates;
  if (scope && candidates.length > 0 && inScope.length === 0) {
    throw new WanderlogValidationError(
      `"${ref}" is not in ${scope.label}.`,
      "Drop day/section to use the block's own day or section, or pick a block in the target.",
    );
  }
  const anchor = pickUniqueBlock(trip, ref, `${relation} target`, inScope);
  return { anchor, index: relation === "before" ? anchor.blockIndex : anchor.blockIndex + 1 };
}

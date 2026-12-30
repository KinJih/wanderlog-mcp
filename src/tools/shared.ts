import { rememberOperation } from "./operations.js";
import { previewTransaction, trackGeneratedId } from "./preview.js";
import type { AppContext } from "../context.js";
import type { CacheEntry } from "../cache/trip-cache.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import { resolveDay } from "../resolvers/day.js";
import { type DeltaOp, LINE_FORMATS, deltaPlainText, markdownToDelta } from "../rich-text.js";
import type {
  AirportEndpoint,
  Block,
  ChecklistItem,
  Geo,
  PlaceBlock,
  PlaceData,
  QuillDelta,
  RentalCarEndpoint,
  Section,
  TransitEndpoint,
  TripPlan,
} from "../types.js";
import { isChecklistBlock, isPlaceBlock } from "../types.js";

/**
 * Per-trip mutex — serializes submits against the same trip so concurrent
 * callers can't race each other on the ShareDB version vector. Without this,
 * parallel Promise.all batches of mutations all read the cache at version N
 * simultaneously and submit stale ops that the server rejects as conflicts.
 */
const submitLocks = new Map<string, Promise<unknown>>();

async function withSubmitLock<T>(tripKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = submitLocks.get(tripKey) ?? Promise.resolve();
  // Chain regardless of whether the previous op succeeded or failed —
  // one failed op should not permanently block the queue.
  const next = prev.then(fn, fn);
  // The map always holds a never-rejecting tail so the next caller can chain
  // onto it safely. Dead promises are negligible; the map is keyed by trip.
  submitLocks.set(
    tripKey,
    next.catch(() => {}),
  );
  return next;
}

/**
 * Run a mutation transaction against a fresh cache entry while holding the
 * per-trip lock. The callback resolves targets and constructs paths from the
 * locked snapshot, then uses `submit` for one or more batches.
 *
 * Rules:
 * - Per-trip mutex: concurrent calls on the same trip serialize automatically.
 * - The callback sees the live cache entry, including after a refetch.
 * - Ambiguous submit failures and cache update failures invalidate the cache.
 * - Confirmed server rejections and callback errors leave the cache intact.
 */
type RefreshSubmitOptions = {
  refreshOnVersionChange: true;
  /** After approval validation, before transport. Undo must not journal itself. */
  prepareUndo?: () => Promise<void>;
  onConfirmedRejection?: () => void;
  /** Revalidate external dependencies after each rate-limit delay. */
  beforeAttempt?: () => void;
  retryOnRateLimit?: false;
  /** The caller records the operation only after an independent readback. */
  deferHistory?: true;
  onVersionChange?: (snapshot: TripPlan) => Promise<void>;
};
type Submit = {
  (ops: Json0Op[]): Promise<void>;
  (ops: Json0Op[], options: RefreshSubmitOptions): Promise<TripPlan>;
};

export async function submitOp<T>(
  ctx: AppContext,
  tripKey: string,
  mutate: (entry: CacheEntry, submit: Submit) => Promise<T> | T,
): Promise<T> {
  return withSubmitLock(tripKey, async () => {
    let currentEntry = await ctx.tripCache.getEntry(tripKey);
    const live = currentEntry;
    const version = live.version;
    const transaction = previewTransaction(tripKey, live.snapshot, version);
    if (transaction?.preview) currentEntry = { ...live, snapshot: structuredClone(live.snapshot) };
    const entry = new Proxy(currentEntry, {
      get: (_initialEntry, property) => Reflect.get(currentEntry, property),
    });
    let client = ctx.pool.get(tripKey);
    function submit(ops: Json0Op[]): Promise<void>;
    function submit(ops: Json0Op[], options: RefreshSubmitOptions): Promise<TripPlan>;
    async function submit(
      ops: Json0Op[],
      _options?: RefreshSubmitOptions,
    ): Promise<void | TripPlan> {
      if (transaction) {
        if (live.version !== version || client.version !== version || !client.isSubscribed) {
          throw new WanderlogValidationError("Trip changed. Preview again before saving.");
        }
        const simulated = transaction.plan(ops);
        if (simulated) {
          currentEntry.snapshot = simulated;
          return _options?.refreshOnVersionChange ? simulated : undefined;
        }
      }
      if (_options?.prepareUndo) {
        await _options.prepareUndo();
        if (live.version !== version || client.version !== version || !client.isSubscribed) {
          throw new WanderlogValidationError("Trip changed while preparing undo.");
        }
      }
      const before = currentEntry.snapshot;
      const submittedVersion = client.version;
      try {
        if (!client.isSubscribed) {
          throw new WanderlogError(`Trip ${tripKey} is not subscribed`, "not_subscribed");
        }
        await submitWithRateLimitRetry(
          client,
          ops,
          _options?.beforeAttempt,
          _options?.retryOnRateLimit,
        );
      } catch (err) {
        if (isConfirmedNonApplication(err)) {
          _options?.onConfirmedRejection?.();
        } else {
          ctx.tripCache.invalidate(tripKey);
          if (currentEntry.version !== submittedVersion && _options?.onVersionChange) {
            await _options.onVersionChange(currentEntry.snapshot);
          }
        }
        throw err;
      }

      if (
        client.isSubscribed &&
        currentEntry.version === submittedVersion &&
        client.version === submittedVersion + 1
      ) {
        try {
          ctx.tripCache.applyLocalOp(tripKey, ops, client.version);
        } catch {
          ctx.tripCache.invalidate(tripKey);
          throw savedWriteUnverified();
        }
        if (!_options?.prepareUndo && !_options?.deferHistory)
          rememberOperation(ctx, before, entry.snapshot, client.version, ops);
        if (_options?.refreshOnVersionChange) return entry.snapshot;
        return;
      }

      // The server may have transformed our op. Refetch so callers can
      // verify the accepted write against the authoritative snapshot.
      ctx.tripCache.invalidate(tripKey, client);
      if (_options?.onVersionChange) await _options.onVersionChange(currentEntry.snapshot);
      try {
        currentEntry = await ctx.tripCache.getEntry(tripKey);
        client = currentEntry.client;
      } catch {
        ctx.tripCache.invalidate(tripKey);
        throw savedWriteUnverified();
      }
      if (_options?.refreshOnVersionChange) return entry.snapshot;
    }

    return mutate(entry, submit);
  });
}

function savedWriteUnverified(): WanderlogError {
  return new WanderlogError(
    "Wanderlog saved the write, but the updated trip could not be verified.",
    "write_saved_unverified",
    "Re-read the trip with wanderlog_get_trip before retrying to avoid a duplicate write.",
  );
}

const CONFIRMED_NON_APPLICATION_CODES = new Set([
  "empty_op",
  "rate_limited",
  "stale_target",
  "ws_not_open",
  "ws_op_rejected",
]);

function isConfirmedNonApplication(err: unknown): boolean {
  return err instanceof WanderlogError && CONFIRMED_NON_APPLICATION_CODES.has(err.code);
}

const RATE_LIMIT_RETRY_DELAYS_MS = [2_000, 4_000, 8_000];

// A rate-limited op (code 4001) is rejected before the server processes it —
// it never acks and never applies — so resubmitting the same ops at the same
// version is safe. Burst mutations (e.g. an LLM building a full itinerary)
// hit the limit routinely; waiting out the window beats surfacing an error.
async function submitWithRateLimitRetry(
  client: { readonly version: number; submit(ops: Json0Op[]): Promise<void> },
  ops: Json0Op[],
  beforeAttempt?: () => void,
  retryOnRateLimit = true,
): Promise<void> {
  const version = client.version;
  let attempt = 0;
  for (;;) {
    beforeAttempt?.();
    try {
      await client.submit(ops);
      return;
    } catch (err) {
      const isRateLimit = err instanceof WanderlogError && err.code === "rate_limited";
      if (!retryOnRateLimit || !isRateLimit || attempt >= RATE_LIMIT_RETRY_DELAYS_MS.length) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, RATE_LIMIT_RETRY_DELAYS_MS[attempt]));
      if (client.version !== version) {
        throw new WanderlogError(
          "The trip changed while waiting to retry. Retry the request against the updated trip.",
          "stale_target",
        );
      }
      attempt += 1;
    }
  }
}

/** Wanderlog block IDs are 9-digit numeric. Sections use the same format. */
export function generateBlockId(): number {
  return trackGeneratedId(Math.floor(Math.random() * 1_000_000_000));
}

export function createIdAllocator(trip: TripPlan) {
  const used = new Set<number>();
  for (const expense of trip.itinerary.budget?.expenses ?? []) {
    if (typeof expense.blockId === "number") used.add(expense.blockId);
  }
  for (const section of trip.itinerary.sections) {
    used.add(section.id);
    for (const b of section.blocks) {
      used.add(b.id);
      if (isChecklistBlock(b)) for (const item of b.items) used.add(item.id);
    }
  }
  return () => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const id = generateBlockId();
      if (!used.has(id)) {
        used.add(id);
        return id;
      }
    }
    throw new WanderlogValidationError("Could not allocate independent IDs. No changes made.");
  };
}

/**
 * Build a new custom section matching the shape Wanderlog inserts from its UI.
 * Always type "normal" / mode "placeList" — day sections are managed by update-trip-dates.
 */
export function buildSectionObject(heading: string): Section {
  return {
    id: generateBlockId(),
    type: "normal",
    mode: "placeList",
    heading,
    date: null,
    blocks: [],
    text: { ops: [{ insert: "\n" }] },
    placeMarkerColor: "#3498db",
    placeMarkerIcon: "map-marker",
  };
}

/**
 * Resolves a natural-language section reference to its index and Section object.
 * Resolution order:
 *   1. "places to visit" / "places" → the default placeList section (via findPlacesToVisitSection)
 *   2. Case-insensitive heading match across all sections
 * Returns null when no section matches.
 */
export function findSectionByRef(
  trip: TripPlan,
  ref: string,
): { index: number; section: Section } | null {
  const resolved = resolveSectionRef(trip, ref);
  return resolved.kind === "unique" ? resolved.match : null;
}

export type SectionMatch = { index: number; section: Section };

export type SectionRefResult =
  | { kind: "unique"; match: SectionMatch }
  | { kind: "ambiguous"; candidates: SectionMatch[] }
  | { kind: "none" };

/**
 * Resolve a section heading without silently picking the first duplicate.
 * The default list aliases remain unambiguous because they resolve by section
 * identity instead of heading. All other headings return every match so
 * mutation tools can fail safely when a trip contains duplicate list names.
 */
export function resolveSectionRef(trip: TripPlan, ref: string): SectionRefResult {
  const normalized = ref.trim().toLowerCase();
  if (normalized === "places to visit" || normalized === "places") {
    const found = findPlacesToVisitSection(trip);
    return found ? { kind: "unique", match: found } : { kind: "none" };
  }

  const candidates: SectionMatch[] = [];
  for (let i = 0; i < trip.itinerary.sections.length; i++) {
    const section = trip.itinerary.sections[i]!;
    if (section.heading.trim().toLowerCase() === normalized) {
      candidates.push({ index: i, section });
    }
  }
  if (candidates.length === 0) return { kind: "none" };
  if (candidates.length === 1) return { kind: "unique", match: candidates[0]! };
  return { kind: "ambiguous", candidates };
}

const FILLER_WORDS = new Set(["the", "my", "our", "a", "an", "and", "list", "section"]);

function listWords(value: string): string[] {
  return value
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function singular(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && /(?:ss|x|z|ch|sh)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/**
 * Words that identify a list: accents, case, punctuation, "&"/"and", plurals and
 * filler like "my … list" removed. Falls back to the raw words when a heading is
 * made only of filler (a list literally named "My List").
 */
function canonicalWords(value: string): string[] {
  const words = listWords(value).map(singular);
  const meaningful = words.filter((word) => !FILLER_WORDS.has(word));
  return meaningful.length > 0 ? meaningful : words;
}

function listHeadingOf(trip: TripPlan, index: number): string {
  const section = trip.itinerary.sections[index]!;
  if (findPlacesToVisitSection(trip)?.index === index) return "Places to visit";
  return section.heading.trim();
}

/** Undated, non-system sections that can hold places, notes, and checklists. */
export function listUndatedLists(trip: TripPlan): Array<SectionMatch & { heading: string }> {
  const lists: Array<SectionMatch & { heading: string }> = [];
  trip.itinerary.sections.forEach((section, index) => {
    if (section.mode === "dayPlan" || isSystemSection(section)) return;
    lists.push({ index, section, heading: listHeadingOf(trip, index) || "(untitled)" });
  });
  return lists;
}

export function describeAvailableLists(trip: TripPlan): string {
  const headings = listUndatedLists(trip).map((list) => `"${list.heading}"`);
  return headings.length > 0
    ? `Available lists: ${headings.join(", ")}.`
    : "The trip has no lists.";
}

export type ListRefOptions = {
  /** Allow "coffee" → "Coffee Shops". Off when the caller would otherwise create a new list. */
  allowPartial?: boolean;
};

/**
 * Resolves a list name the way a person would say it, trying progressively looser
 * tiers and stopping at the first tier with any match:
 *   1. exact heading among undated lists (plus the "places" alias for the default list)
 *   2. canonical form among lists (case, accents, punctuation, "&", plurals,
 *      "my … list" ignored)
 *   3. exact heading on a dated day / system section, so callers can explain the mix-up
 *   4. partial: every word of the ref is a whole word of the heading ("coffee" →
 *      "Coffee Shops"); the heading with the highest share of covered words wins,
 *      ties are ambiguous. Whole words only, so "bar" never lands in "Barcelona".
 * Lists are preferred over same-named days, so a list called "Arrival day" is never
 * rejected just because a day carries that heading too. Only genuinely
 * indistinguishable candidates come back ambiguous.
 */
export function resolveListRef(
  trip: TripPlan,
  ref: string,
  { allowPartial = true }: ListRefOptions = {},
): SectionRefResult {
  const lists = listUndatedLists(trip);
  const toResult = (matches: SectionMatch[]): SectionRefResult => {
    if (matches.length === 0) return { kind: "none" };
    if (matches.length === 1) {
      return { kind: "unique", match: { index: matches[0]!.index, section: matches[0]!.section } };
    }
    return {
      kind: "ambiguous",
      candidates: matches.map(({ index, section }) => ({ index, section })),
    };
  };

  const trimmed = ref.trim().toLowerCase();
  if (!trimmed) return { kind: "none" };

  const exactLists = lists.filter((list) => list.heading.toLowerCase() === trimmed);
  if (exactLists.length > 0) return toResult(exactLists);
  if (trimmed === "places") {
    const defaults = findPlacesToVisitSection(trip);
    if (defaults) return { kind: "unique", match: defaults };
  }

  const wanted = canonicalWords(ref);
  if (!wanted.length) return { kind: "none" };
  const scored = lists.map((list) => ({ ...list, words: canonicalWords(list.heading) }));

  const wantedKey = wanted.join(" ");
  const canonical = scored.filter((list) => list.words.join(" ") === wantedKey);
  if (canonical.length > 0) return toResult(canonical);

  const exactAny = resolveSectionRef(trip, ref);
  if (exactAny.kind !== "none") return exactAny;

  if (!allowPartial || wantedKey.length < 3) return { kind: "none" };

  const partial = scored
    .map((list) => {
      const used = new Set<number>();
      for (const word of wanted) {
        const hit = list.words.findIndex((candidate, i) => !used.has(i) && candidate === word);
        if (hit < 0) return null;
        used.add(hit);
      }
      return { ...list, coverage: used.size / list.words.length };
    })
    .filter((list): list is NonNullable<typeof list> => list !== null);
  if (partial.length === 0) return { kind: "none" };
  const best = Math.max(...partial.map((list) => list.coverage));
  return toResult(partial.filter((list) => list.coverage === best));
}

/** Display name of an undated list ("Places to visit" for the default list). */
export function listHeading(trip: TripPlan, match: SectionMatch): string {
  return listHeadingOf(trip, match.index) || "(untitled)";
}

export function headingsOf(trip: TripPlan, candidates: SectionMatch[]): string {
  return candidates.map((c) => `"${listHeading(trip, c)}"`).join(", ");
}

export function ambiguousListMessage(
  trip: TripPlan,
  ref: string,
  candidates: SectionMatch[],
): string {
  const headings = candidates.map((c) => listHeading(trip, c));
  if (new Set(headings.map((h) => h.toLowerCase())).size === 1) {
    return `List "${ref}" is ambiguous: ${headings.length} lists are named "${headings[0]}". Rename one in Wanderlog, then retry.`;
  }
  return `List "${ref}" is ambiguous: it matches ${headingsOf(trip, candidates)}. Retry with the exact heading.`;
}

const SYSTEM_SECTION_TYPES = new Set(["hotels", "flights", "transit", "rentalCars"]);

export function isSystemSection(section: Section): boolean {
  return SYSTEM_SECTION_TYPES.has(section.type);
}

/** Custom undated lists that users may rename, delete, or reorder. */
export function isCustomSection(trip: TripPlan, index: number): boolean {
  const section = trip.itinerary.sections[index];
  if (!section || section.mode === "dayPlan" || isSystemSection(section)) return false;
  return findPlacesToVisitSection(trip)?.index !== index;
}

export function describeSection(section: Section): string {
  if (section.mode === "dayPlan" && section.date) return `day ${section.date}`;
  return `section "${section.heading || "(untitled)"}"`;
}

export function findBlockById(
  trip: TripPlan,
  blockId: number,
): { sectionIndex: number; blockIndex: number; section: Section; block: Block } | null {
  for (let sectionIndex = 0; sectionIndex < trip.itinerary.sections.length; sectionIndex++) {
    const section = trip.itinerary.sections[sectionIndex]!;
    const blockIndex = section.blocks.findIndex((block) => block.id === blockId);
    if (blockIndex >= 0) {
      return {
        sectionIndex,
        blockIndex,
        section,
        block: section.blocks[blockIndex]!,
      };
    }
  }
  return null;
}

export function assertBlockAtPath(
  trip: TripPlan,
  sectionIndex: number,
  blockIndex: number,
  blockId: number,
): Block {
  const block = trip.itinerary.sections[sectionIndex]?.blocks[blockIndex];
  if (!block || block.id !== blockId) {
    throw new WanderlogError(`Block ${blockId} moved while preparing the mutation`, "stale_target");
  }
  return block;
}

export function requireUserId(ctx: AppContext): number {
  if (ctx.userId == null) {
    throw new WanderlogError("User ID not available — auth probe has not completed", "no_user_id");
  }
  return ctx.userId;
}

/**
 * Build a newly-inserted place block matching Wanderlog's schema.
 * Based on the shape captured in HAR during real trip-add operations.
 */
export function buildPlaceBlock(
  place: PlaceData,
  userId: number,
  extras: {
    id?: number;
    hotel?: {
      checkIn: string;
      checkOut: string;
      travelerNames?: string[];
      confirmationNumber?: string | null;
    };
    startTime?: string;
    endTime?: string;
  } = {},
): PlaceBlock {
  const base: Record<string, unknown> = {
    id: extras.id ?? generateBlockId(),
    type: "place",
    place,
    text: { ops: [{ insert: "\n" }] },
    addedBy: { type: "user", userId },
    imageSize: "small",
    upvotedBy: [],
    travelMode: null,
    attachments: [],
  };
  if (extras.hotel) {
    base.hotel = {
      checkIn: extras.hotel.checkIn,
      checkOut: extras.hotel.checkOut,
      travelerNames: extras.hotel.travelerNames ?? [],
      confirmationNumber: extras.hotel.confirmationNumber ?? null,
    };
  }
  if (extras.startTime) base.startTime = extras.startTime;
  if (extras.endTime) base.endTime = extras.endTime;
  return base as unknown as PlaceBlock;
}

/**
 * Finds the "Places to visit" section (the default normal+placeList section
 * at the top of every trip). Returns its index in trip.itinerary.sections.
 */
export function findPlacesToVisitSection(trip: TripPlan): {
  index: number;
  section: Section;
} | null {
  for (let i = 0; i < trip.itinerary.sections.length; i++) {
    const s = trip.itinerary.sections[i]!;
    if (
      s.type === "normal" &&
      s.mode === "placeList" &&
      (s.heading === "Places to visit" || s.heading === "")
    ) {
      return { index: i, section: s };
    }
  }
  return null;
}

/** Finds the first hotels-type section in the trip. */
export function findHotelsSection(trip: TripPlan): {
  index: number;
  section: Section;
} | null {
  for (let i = 0; i < trip.itinerary.sections.length; i++) {
    const s = trip.itinerary.sections[i]!;
    if (s.type === "hotels") return { index: i, section: s };
  }
  return null;
}

/**
 * Finds a day section by ISO date. Returns null if no matching section exists
 * (e.g. the date is outside the trip range).
 */
export function findDaySectionByDate(
  trip: TripPlan,
  isoDate: string,
): { index: number; section: Section } | null {
  for (let i = 0; i < trip.itinerary.sections.length; i++) {
    const s = trip.itinerary.sections[i]!;
    if (s.mode === "dayPlan" && s.date === isoDate) {
      return { index: i, section: s };
    }
  }
  return null;
}

/**
 * Returns a search-biasing location for the trip. Tries in order:
 *   1. The first place block with geometry (most specific)
 *   2. The trip's first associated geo (from /api/tripPlans/{key} resources)
 *   3. Null if both are absent
 */
export function findTripCenter(trip: TripPlan, geos?: Geo[]): { lat: number; lng: number } | null {
  for (const section of trip.itinerary.sections) {
    for (const block of section.blocks) {
      if (!isPlaceBlock(block)) continue;
      const loc = block.place.geometry?.location;
      if (loc) return loc;
    }
  }
  const first = geos?.[0];
  if (first) return { lat: first.latitude, lng: first.longitude };
  return null;
}

/**
 * Resolves the target section for adding a block — either a specific day
 * or the "Places to visit" list. Shared by add-place, add-note, add-checklist.
 */
export type TargetSection = {
  index: number;
  section: Section;
  label: string;
};

export function findTargetSection(trip: TripPlan, day?: string): TargetSection {
  if (day) {
    const daySection = resolveDay(trip, day);
    const found = findDaySectionByDate(trip, daySection.date!);
    if (!found) {
      throw new WanderlogValidationError(`Day ${day} not found in trip`);
    }
    return { index: found.index, section: found.section, label: `day ${daySection.date}` };
  }
  const places = findPlacesToVisitSection(trip);
  if (!places) {
    throw new WanderlogError(
      "Trip has no 'Places to visit' list",
      "no_places_section",
      "This is unexpected — Wanderlog usually creates one automatically. Try adding to a specific day instead.",
    );
  }
  return { index: places.index, section: places.section, label: "places to visit" };
}

/**
 * Resolves a block target when callers support both dated days and named
 * undated sections. A named section takes precedence over a day, matching the
 * public add-note/add-checklist contract.
 */
export function findBlockTargetSection(
  trip: TripPlan,
  target: { day?: string; section?: string },
  blockLabel: string,
): TargetSection {
  if (target.section !== undefined) {
    const resolved = resolveListRef(trip, target.section);
    if (resolved.kind === "none") {
      throw new WanderlogValidationError(
        `Section "${target.section}" not found in trip "${trip.title}". ${describeAvailableLists(trip)} Create it with wanderlog_add_section.`,
      );
    }
    if (resolved.kind === "ambiguous") {
      throw new WanderlogValidationError(
        ambiguousListMessage(trip, target.section, resolved.candidates),
      );
    }
    const found = resolved.match;
    if (found.section.mode === "dayPlan") {
      throw new WanderlogValidationError(
        `Section "${found.section.heading || target.section}" is a dated section. Use the "day" parameter to add a ${blockLabel} to an itinerary day.`,
      );
    }
    return {
      index: found.index,
      section: found.section,
      label: `section "${found.section.heading || target.section}"`,
    };
  }

  return findTargetSection(trip, target.day);
}

/** Build a note block matching the shape captured from the Wanderlog UI. */
export function buildNoteBlock(userId: number, text = ""): Record<string, unknown> {
  return {
    id: generateBlockId(),
    type: "note",
    text: buildNoteDelta(text),
    addedBy: { type: "user", userId },
    attachments: [],
  };
}

export function buildTransitBlock(
  type: "ferry" | "bus" | "train",
  userId: number,
  args: {
    carrier: string;
    depart: TransitEndpoint;
    arrive: TransitEndpoint;
    confirmationNumber?: string;
    travelerNames?: string[];
    notes?: string;
  },
): Block {
  const block: Record<string, unknown> = {
    id: generateBlockId(),
    type,
    carrier: args.carrier,
    depart: args.depart,
    arrive: args.arrive,
    addedBy: { type: "user", userId },
    text: buildNoteDelta(args.notes),
    attachments: [],
  };
  if (args.confirmationNumber) block.confirmationNumber = args.confirmationNumber;
  if (args.travelerNames && args.travelerNames.length > 0) {
    block.travelerNames = args.travelerNames;
  }
  return block as unknown as Block;
}

export function buildRentalCarBlock(
  userId: number,
  args: {
    pickUp: RentalCarEndpoint;
    dropOff: RentalCarEndpoint;
    confirmationNumber?: string;
    travelerNames?: string[];
    notes?: string;
  },
): Block {
  const block: Record<string, unknown> = {
    id: generateBlockId(),
    type: "rentalCar",
    addedBy: { type: "user", userId },
    pickUp: args.pickUp,
    dropOff: args.dropOff,
    text: buildNoteDelta(args.notes),
    attachments: [],
  };
  if (args.confirmationNumber) block.confirmationNumber = args.confirmationNumber;
  if (args.travelerNames && args.travelerNames.length > 0) {
    block.travelerNames = args.travelerNames;
  }
  return block as unknown as Block;
}

/** Field order and empty defaults copied from a flight added in the Wanderlog web app. */
export function buildFlightBlock(
  userId: number,
  args: {
    airline: { iata: string; name: string; icao?: string };
    number: number;
    depart: AirportEndpoint;
    arrive: AirportEndpoint;
    confirmationNumber?: string;
    travelerNames?: string[];
    notes?: string;
  },
): Block {
  const airline: Record<string, string> = { iata: args.airline.iata };
  if (args.airline.icao) airline.icao = args.airline.icao;
  airline.name = args.airline.name;
  airline.localizedName = args.airline.name;
  return {
    id: generateBlockId(),
    type: "flight",
    flightInfo: { airline, number: args.number },
    depart: { ...args.depart, type: "depart" },
    arrive: { ...args.arrive, type: "arrive" },
    addedBy: { type: "user", userId },
    text: buildNoteDelta(args.notes),
    travelerNames: args.travelerNames ?? [],
    confirmationNumber: args.confirmationNumber ?? "",
    attachments: [],
  } as unknown as Block;
}

type ReservationSectionType = "flights" | "transit" | "rentalCars";

const TRANSIT_SECTION_META: Record<
  ReservationSectionType,
  { heading: string; placeMarkerIcon: string; placeMarkerColor: string }
> = {
  // UNVERIFIED: Every captured trip already contained a Flights section.
  // The marker icon and color for a newly created section are guesses.
  flights: { heading: "Flights", placeMarkerIcon: "airplane", placeMarkerColor: "#3d8ed8" },
  transit: { heading: "Transit", placeMarkerIcon: "subway", placeMarkerColor: "#17b978" },
  rentalCars: { heading: "Rental cars", placeMarkerIcon: "car", placeMarkerColor: "#38a4a6" },
};

/**
 * Build a JSON0 `li` op that places `block` into the section of `sectionType`.
 * Appends to an existing section's blocks, or inserts a new section (block
 * embedded) at the end of itinerary.sections. Resolve-by-type keeps us safe
 * against unstable indices (invariant #6).
 */
export function sectionInsertOp(
  trip: TripPlan,
  sectionType: ReservationSectionType,
  block: Block,
): Json0Op {
  const sections = trip.itinerary.sections;
  const index = sections.findIndex((s) => s.type === sectionType);
  if (index >= 0) {
    return {
      p: ["itinerary", "sections", index, "blocks", sections[index]!.blocks.length],
      li: block,
    };
  }
  const meta = TRANSIT_SECTION_META[sectionType];
  const section = {
    id: generateBlockId(),
    type: sectionType,
    mode: "placeList",
    heading: meta.heading,
    date: null,
    blocks: [block],
    placeMarkerColor: meta.placeMarkerColor,
    placeMarkerIcon: meta.placeMarkerIcon,
    text: { ops: [{ insert: "\n" }] },
  };
  return { p: ["itinerary", "sections", sections.length], li: section };
}

export function validateChronology(
  startLabel: string,
  startDate: string,
  startTime: string,
  endLabel: string,
  endDate: string,
  endTime: string,
): void {
  for (const [label, d] of [
    [`${startLabel}_date`, startDate],
    [`${endLabel}_date`, endDate],
  ] as const) {
    if (!isValidDate(d)) {
      throw new WanderlogValidationError(`Invalid ${label}: "${d}". Use YYYY-MM-DD.`);
    }
  }
  for (const [label, t] of [
    [`${startLabel}_time`, startTime],
    [`${endLabel}_time`, endTime],
  ] as const) {
    if (!TIME_REGEX.test(t)) {
      throw new WanderlogValidationError(`Invalid ${label}: "${t}". Use HH:mm (00:00–23:59).`);
    }
  }
  // Zero-padded ISO "YYYY-MM-DDTHH:mm" sorts chronologically as a string.
  if (`${endDate}T${endTime}` < `${startDate}T${startTime}`) {
    throw new WanderlogValidationError(
      `${endLabel} (${endDate} ${endTime}) must be on or after ${startLabel} (${startDate} ${startTime}).`,
    );
  }
}

/** Resolve a place-name query to full PlaceData, biased to the trip center. */
export async function resolveEndpointPlace(
  ctx: AppContext,
  trip: TripPlan,
  geos: Geo[] | undefined,
  query: string,
): Promise<PlaceData> {
  const center = findTripCenter(trip, geos);
  if (!center) {
    throw new WanderlogValidationError(
      `Cannot resolve "${query}" in "${trip.title}" because no location anchor is available`,
      "This trip has no associated geo and no existing places.",
    );
  }
  const predictions = await ctx.rest.searchPlacesAutocomplete({
    input: query,
    sessionToken: crypto.randomUUID(),
    location: { latitude: center.lat, longitude: center.lng },
    radius: 15000,
  });
  if (predictions.length === 0) {
    throw new WanderlogError(
      `No place found matching "${query}" near ${trip.title}`,
      "place_not_found",
      "Try a more specific name or check the spelling.",
    );
  }
  return ctx.rest.getPlaceDetails(predictions[0]!.place_id);
}

export function buildChecklistItem(text: string): ChecklistItem {
  return {
    id: generateBlockId(),
    checked: false,
    text: buildNoteDelta(text),
  };
}

/** Build a checklist block with pre-populated items. */
export function buildChecklistBlock(
  items: string[],
  title: string,
  userId: number,
): Record<string, unknown> {
  const checklistItems = items.map(buildChecklistItem);
  return {
    id: generateBlockId(),
    type: "checklist",
    items: checklistItems,
    title,
    addedBy: { type: "user", userId },
    attachments: [],
  };
}

const TIME_REGEX = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export function validateTimeInputs(startTime?: string, endTime?: string, overnight = false): void {
  if (startTime && !TIME_REGEX.test(startTime)) {
    throw new WanderlogValidationError(
      `Invalid start_time: "${startTime}". Hours must be between 00 and 23, and minutes between 00 and 59.`,
    );
  }
  if (endTime && !TIME_REGEX.test(endTime)) {
    throw new WanderlogValidationError(
      `Invalid end_time: "${endTime}". Hours must be between 00 and 23, and minutes between 00 and 59.`,
    );
  }
  if (startTime && endTime && endTime < startTime && !overnight) {
    throw new WanderlogValidationError(
      `end_time (${endTime}) is earlier than start_time (${startTime}). Set overnight: true if the visit ends after midnight.`,
    );
  }
  if (startTime && endTime && startTime === endTime) {
    throw new WanderlogValidationError(
      `end_time (${endTime}) must differ from start_time (${startTime}).`,
    );
  }
}

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export function isValidDate(dateStr: string): boolean {
  if (!DATE_REGEX.test(dateStr)) return false;

  const [year, month, day] = dateStr.split("-").map((s) => parseInt(s, 10));
  const date = new Date(Date.UTC(year!, month! - 1, day!));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month! - 1 && date.getUTCDate() === day
  );
}

export function validateDateRange(startDate: string, endDate: string): void {
  // Both dates are validated as YYYY-MM-DD before this runs, so a
  // lexicographic compare matches chronological order.
  if (startDate > endDate) {
    throw new WanderlogValidationError(
      `end_date (${endDate}) must be on or after start_date (${startDate}).`,
    );
  }
}

/**
 * Length in Quill units, where an embed counts as one. Sizing a delete off the
 * plain text instead leaves part of the old note behind when it holds an image.
 */
export function quillLength(delta: QuillDelta | undefined): number {
  return (delta?.ops ?? []).reduce((total, op) => {
    if (typeof op.insert === "string") return total + op.insert.length;
    return op.insert === undefined ? total : total + 1;
  }, 0);
}

export function normalizeNote(note: string): string {
  return note.replace(/\n+$/, "");
}

/**
 * A bare `insert` inserts at offset 0 rather than replacing, so the existing
 * note has to be deleted explicitly. The document's trailing newline is kept
 * and the replacement goes in ahead of it; since that newline holds the last
 * line's list format, it is retained with the new line's format.
 */
export function buildNoteReplaceDelta(
  existing: QuillDelta | undefined,
  note: string,
): Array<Record<string, unknown>> {
  const lastOp = existing?.ops?.at(-1);
  const keepsTerminator = typeof lastOp?.insert === "string" && lastOp.insert.endsWith("\n");
  const deleteLen = quillLength(existing) - (keepsTerminator ? 1 : 0);

  const ops: DeltaOp[] = markdownToDelta(`${normalizeNote(note)}\n`);
  if (deleteLen > 0) ops.unshift({ delete: deleteLen });
  if (!keepsTerminator) return ops;

  const terminator = ops.pop()!;
  const text = terminator.insert as string;
  if (text.length > 1) ops.push({ ...terminator, insert: text.slice(0, -1) });

  const format: Record<string, unknown> = {};
  for (const key of LINE_FORMATS) {
    const next = terminator.attributes?.[key] ?? null;
    if ((lastOp?.attributes?.[key] ?? null) !== next) format[key] = next;
  }
  if (Object.keys(format).length > 0) ops.push({ retain: 1, attributes: format });
  return ops;
}

/**
 * Appends inline text to the end of an existing note, after a space, without
 * touching the existing text or formatting. Text starting with punctuation
 * (". Free.") attaches directly, so a note written without a final full stop
 * can be continued as a new sentence. The insert goes ahead of the
 * document's trailing newline, which keeps the last line's list format. An
 * empty note is replaced instead, so it doesn't start with a stray space.
 */
export function buildNoteAppendDelta(
  existing: QuillDelta | undefined,
  text: string,
): Array<Record<string, unknown>> {
  const before = normalizeNote(deltaPlainText(existing));
  const hasEmbed = existing?.ops?.some((op) => typeof op.insert === "object" && op.insert !== null);
  if (!hasEmbed && before.trim() === "") return buildNoteReplaceDelta(existing, text);

  const lastOp = existing?.ops?.at(-1);
  const keepsTerminator = typeof lastOp?.insert === "string" && lastOp.insert.endsWith("\n");
  const length = quillLength(existing);
  const ops: DeltaOp[] = [{ retain: keepsTerminator ? length - 1 : length }];
  const separator = before ? appendSeparator(before, text) : "";
  ops.push(...markdownToDelta(`${separator}${normalizeNote(text)}`, { blocks: false }));
  if (!keepsTerminator) ops.push({ insert: "\n" });
  return ops;
}

function appendSeparator(before: string, text: string): string {
  return /\s$/.test(before) || /^[.,;:!?)]/.test(text) ? "" : " ";
}

/** Note text as a fresh Quill document, with the trailing newline Quill expects. */
export function buildNoteDelta(text: string | undefined): QuillDelta {
  return { ops: text ? markdownToDelta(`${text}\n`) : [{ insert: "\n" }] };
}

// Preserve displayed local time even for ISO timestamps with offsets.
export function localClockMinutes(value?: string): number | undefined {
  if (typeof value !== "string") return;
  const match =
    /^(?:(\d{4}-\d{2}-\d{2})T)?([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/.exec(
      value,
    );
  if (!match || (match[1] && !isValidDate(match[1]))) return;
  return Number(match[2]) * 60 + Number(match[3]);
}

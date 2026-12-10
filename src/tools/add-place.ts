import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import { resolveDay } from "../resolvers/day.js";
import { NOTE_MARKDOWN_HINT } from "../rich-text.js";
import type { PlaceData, Section } from "../types.js";
import { NOTE_REF_HINT, countPlacements, positionIndex, resolveAnchor } from "./block-ref.js";
import {
  describeSection,
  buildNoteDelta,
  buildPlaceBlock,
  buildSectionObject,
  describeAvailableLists,
  findBlockById,
  findDaySectionByDate,
  findPlacesToVisitSection,
  findTripCenter,
  ambiguousListMessage,
  isSystemSection,
  resolveListRef,
  requireUserId,
  submitOp,
  validateTimeInputs,
} from "./shared.js";

export const addPlaceInputSchema = {
  trip_key: z
    .string()
    .min(1)
    .describe("The trip to add to. Use wanderlog_list_trips if you don't know the key."),
  place: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Name of the place to add. Examples: 'Sensō-ji', 'a ramen place in Shinjuku', 'Louvre'. Will be matched against Google Places near the trip's destination; if multiple match, the top result is used. Required unless 'place_id' is provided.",
    ),
  place_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional Google place_id to add directly, bypassing the free-text search entirely. Get this from a prior wanderlog_search_places call made with response_format: 'detailed' — use it when the top autocomplete match for 'place' resolves to the wrong branch of a chain or the wrong city. Takes precedence over 'place' when both are given.",
    ),
  day: z
    .string()
    .optional()
    .describe(
      "Optional day to add the place to. Accepts 'day 2', 'May 4', or ISO '2026-05-04'. With no day, section, or anchor, the place goes to the trip's 'Places to visit' list.",
    ),
  section: z
    .string()
    .trim()
    .min(1, "section must contain a list name")
    .optional()
    .describe(
      "Custom list to add the place to, by name (e.g. 'Museums', 'Food & Drink', 'Day Trips'). PREFER this over the default 'Places to visit' whenever the trip has a list that fits the place; call wanderlog_list_sections to see the lists. Matching is forgiving: case, punctuation and '&' vs 'and' are ignored, and a unique partial name works ('coffee' → 'Coffee Shops'). An unknown name is an error that lists the available lists; nothing falls back silently. Can be combined with 'day' to add the place to both.",
    ),
  create_list_if_missing: z
    .boolean()
    .optional()
    .describe(
      "When true and 'section' matches no existing list, create a new list with exactly that heading at the end of the trip and add the place to it. Saves a separate wanderlog_add_section call. With this flag, only equivalent names count as a match ('coffee shops' = 'Coffee Shop'); a partial match like 'Coffee' vs 'Coffee Roasters' creates the new list instead.",
    ),
  note: z
    .string()
    .optional()
    .describe(
      `Optional inline note attached directly to this place. Use for practical context: transit directions, what to order, booking tips, time guidance. Appears on the place itself in Wanderlog (not as a separate note block). ${NOTE_MARKDOWN_HINT}`,
    ),
  overnight: z
    .boolean()
    .optional()
    .describe(
      "Set to true to allow an end_time earlier than start_time for a visit that ends after midnight.",
    ),
  start_time: z
    .string()
    .regex(/^\d{2}:\d{2}$/, "must be HH:mm")
    .optional()
    .describe(
      "Optional start time in HH:mm format (e.g. '09:00'). Adds a scheduled time to the place.",
    ),
  end_time: z
    .string()
    .regex(/^\d{2}:\d{2}$/, "must be HH:mm")
    .optional()
    .describe("Optional end time in HH:mm format (e.g. '11:30'). Only used with start_time."),
  position: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      "Optional 1-based position in the target day or section's complete block order (places, notes, checklists and reservations all count). Omit to append at the end.",
    ),
  before: z
    .string()
    .min(1)
    .optional()
    .describe(
      `Optional block to insert the place immediately before: a place or reservation (same references as wanderlog_remove_place, including day filters such as "Central Park on May 4") or a note. ${NOTE_REF_HINT} Without day/section, the anchor must be in a day or place list where the new place can go.`,
    ),
  after: z
    .string()
    .min(1)
    .optional()
    .describe("Optional block to insert the place immediately after; same references as 'before'."),
};

export const addPlaceDescription = `
Adds a place to a Wanderlog trip. Searches for the place near the trip's destination, picks the
best match, and inserts it into either a specific day or the general "Places to visit" list.

If the top autocomplete match for "place" picks the wrong branch of a chain or the wrong city —
a common problem for generic names — call wanderlog_search_places first with
response_format: "detailed" to see numbered candidates with their place_id, then pass the right
one as "place_id" instead. This skips the free-text search and adds that exact place. "place" is
required unless "place_id" is given.

PREFERRED: Use the "note" parameter to attach practical context directly to each place — transit
directions, what to order, booking tips, time guidance. This is better than a separate
wanderlog_add_note call because the note lives on the place itself in the itinerary. Use the
"start_time" and "end_time" parameters to give the place a scheduled time window. For a visit crossing midnight, set overnight: true.

Use standalone wanderlog_add_note only for freestanding commentary between places (neighborhood
context, multi-stop transit, day-level tips that aren't about a specific place).

The place is appended unless one of these places it (use at most one, with a single destination):
- position: a 1-based position in the day or section's complete block order
- before / after: next to a place, reservation, or note ("note: <part of its text>"); the day or
  section is then taken from that block unless "day"/"section" is also given

CUSTOM LISTS: many trips organise places into lists such as "Museums", "Food & Drink" or "Day Trips". When
the trip has a list that fits, pass it as "section" instead of letting the place land in the
default "Places to visit" (wanderlog_list_sections shows the lists). Set
"create_list_if_missing": true to create the list in the same call. To move a place that's
already in the trip, use wanderlog_move_place instead.

Returns a confirmation including the resolved place name and where it was added.
`.trim();

type Args = {
  trip_key: string;
  place?: string;
  place_id?: string;
  day?: string;
  section?: string;
  create_list_if_missing?: boolean;
  note?: string;
  start_time?: string;
  end_time?: string;
  overnight?: boolean;
  position?: number;
  before?: string;
  after?: string;
};

export async function addPlace(
  ctx: AppContext,
  args: Args,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  try {
    const sectionRef = args.section?.trim();
    if (sectionRef === "") {
      throw new WanderlogValidationError("section must contain a list name");
    }
    validateTimeInputs(args.start_time, args.end_time, args.overnight);
    if (!args.place && !args.place_id) {
      throw new WanderlogValidationError("At least one of place or place_id must be provided");
    }
    if (countPlacements(args) > 1) {
      throw new WanderlogValidationError("Provide at most one of position, before, or after.");
    }
    if (countPlacements(args) === 1 && args.day && sectionRef) {
      throw new WanderlogValidationError(
        "position, before and after place the new place in one destination; give either day or section, not both.",
      );
    }
    const anchorRef = args.before ?? args.after;
    const relation = args.before !== undefined ? "before" : "after";
    const userId = requireUserId(ctx);
    const entry = await ctx.tripCache.getEntry(args.trip_key);

    let detail: PlaceData;
    if (args.place_id) {
      detail = await ctx.rest.getPlaceDetails(args.place_id);
    } else {
      const center = findTripCenter(entry.snapshot, entry.geos);
      if (!center) {
        throw new WanderlogValidationError(
          `Cannot add places to "${entry.snapshot.title}" because no location anchor is available`,
          "This trip has no associated geo and no existing places. Add a place via the Wanderlog UI first.",
        );
      }
      const predictions = await ctx.rest.searchPlacesAutocomplete({
        input: args.place!,
        sessionToken: crypto.randomUUID(),
        location: { latitude: center.lat, longitude: center.lng },
        radius: 15000,
      });
      if (predictions.length === 0) {
        throw new WanderlogError(
          `No place found matching "${args.place}" near ${entry.snapshot.title}`,
          "place_not_found",
          {
            hint: "Try a more specific name, or widen the search with wanderlog_search_places first.",
            followUps: [
              `Call wanderlog_search_places with trip_key "${args.trip_key}" and a broader query to see nearby candidates.`,
              "Retry wanderlog_add_place with a more specific place name (include the city or neighborhood).",
            ],
          },
        );
      }
      const topPrediction = predictions[0]!;
      detail = await ctx.rest.getPlaceDetails(topPrediction.place_id);
    }
    const imageKeys = await ctx.rest.getPlacePhotos(detail);

    const mutation = await submitOp(ctx, args.trip_key, async (lockedEntry, submit) => {
      const trip = lockedEntry.snapshot;
      const tripTitle = trip.title;
      type Target = { sectionId: number; label: string; newSection?: Section };
      const targets: Target[] = [];

      if (args.day) {
        const daySection = resolveDay(trip, args.day);
        const found = findDaySectionByDate(trip, daySection.date!);
        if (!found) {
          throw new WanderlogValidationError(`Day ${args.day} not found in trip`);
        }
        targets.push({ sectionId: found.section.id, label: `day ${daySection.date}` });
      }
      if (sectionRef) {
        const resolved = resolveListRef(trip, sectionRef, {
          allowPartial: !args.create_list_if_missing,
        });
        if (resolved.kind === "ambiguous") {
          throw new WanderlogValidationError(
            ambiguousListMessage(trip, sectionRef, resolved.candidates),
          );
        }
        if (resolved.kind === "none") {
          if (!args.create_list_if_missing) {
            throw new WanderlogValidationError(
              `List "${sectionRef}" not found in trip "${trip.title}". ${describeAvailableLists(trip)} Pass create_list_if_missing: true to create it, or use wanderlog_add_section.`,
            );
          }
          const created = buildSectionObject(sectionRef);
          targets.push({
            sectionId: created.id,
            newSection: created,
            label: `new list "${sectionRef}"`,
          });
        } else {
          const found = resolved.match;
          if (found.section.mode === "dayPlan") {
            throw new WanderlogValidationError(
              `"${sectionRef}" is a dated itinerary day. Use the "day" parameter instead.`,
            );
          }
          if (isSystemSection(found.section)) {
            throw new WanderlogValidationError(
              `"${sectionRef}" is a ${found.section.type} section, not a place list. ${describeAvailableLists(trip)}`,
            );
          }
          const heading = found.section.heading.trim() || sectionRef;
          targets.push({ sectionId: found.section.id, label: `list "${heading}"` });
        }
      }
      if (targets.length === 0 && anchorRef !== undefined) {
        const { anchor } = resolveAnchor(trip, anchorRef, relation);
        if (isSystemSection(anchor.section)) {
          throw new WanderlogValidationError(
            `"${anchorRef}" is in the ${anchor.section.type} reservation section. Choose an anchor in a day or place list.`,
          );
        }
        targets.push({ sectionId: anchor.section.id, label: describeSection(anchor.section) });
      }
      if (targets.length === 0) {
        const places = findPlacesToVisitSection(trip);
        if (!places) {
          throw new WanderlogError(
            "Trip has no 'Places to visit' list",
            "no_places_section",
            "This is unexpected — Wanderlog usually creates one automatically. Try adding to a specific day instead.",
          );
        }
        targets.push({ sectionId: places.section.id, label: "places to visit" });
      }

      for (const target of targets) {
        const sections = lockedEntry.snapshot.itinerary.sections;
        const sectionIndex = target.newSection
          ? sections.length
          : sections.findIndex((section) => section.id === target.sectionId);
        const section = target.newSection ?? sections[sectionIndex];
        if (!section) {
          throw new WanderlogError("Target section moved or was removed", "stale_target");
        }
        const count = section.blocks.length;
        let index = count;
        if (args.position !== undefined) {
          index = positionIndex(args.position, count, target.label);
        } else if (anchorRef !== undefined) {
          index = resolveAnchor(lockedEntry.snapshot, anchorRef, relation, target).index;
        }
        if (index < count) target.label += ` at position ${index + 1}`;
        const block = buildPlaceBlock(detail, userId);
        const blockPath = ["itinerary", "sections", sectionIndex, "blocks", index];
        const insertOps: Json0Op[] = [];
        if (target.newSection) {
          insertOps.push({ p: ["itinerary", "sections", sectionIndex], li: target.newSection });
        }
        insertOps.push({ p: blockPath, li: block });
        if (imageKeys.length > 0) {
          insertOps.push({ p: [...blockPath, "imageKeys"], oi: imageKeys });
        }
        await submit(insertOps);

        if (args.note) {
          const inserted = findBlockById(lockedEntry.snapshot, block.id);
          if (!inserted || inserted.block.type !== "place") {
            throw new WanderlogError("Inserted place could not be found", "stale_target");
          }
          await submit([
            {
              p: [
                "itinerary",
                "sections",
                inserted.sectionIndex,
                "blocks",
                inserted.blockIndex,
                "text",
              ],
              t: "rich-text",
              o: buildNoteDelta(args.note).ops,
            },
          ]);
        }

        if (args.start_time || args.end_time) {
          const inserted = findBlockById(lockedEntry.snapshot, block.id);
          if (!inserted || inserted.block.type !== "place") {
            throw new WanderlogError("Inserted place could not be found", "stale_target");
          }
          const currentPath = [
            "itinerary",
            "sections",
            inserted.sectionIndex,
            "blocks",
            inserted.blockIndex,
          ];
          const timeOps: Json0Op[] = [];
          if (args.start_time) {
            timeOps.push({ p: [...currentPath, "startTime"], oi: args.start_time });
          }
          if (args.end_time) {
            timeOps.push({ p: [...currentPath, "endTime"], oi: args.end_time });
          }
          await submit(timeOps);
        }
      }
      return {
        labelList: targets.map((target) => target.label).join(" and "),
        tripTitle,
      };
    });

    const parts = [`Added ${detail.name} to ${mutation.labelList} in "${mutation.tripTitle}".`];
    if (args.start_time) {
      parts.push(`Scheduled: ${args.start_time}${args.end_time ? `–${args.end_time}` : ""}.`);
    }
    if (args.note) {
      const preview = args.note.length > 60 ? `${args.note.slice(0, 57)}…` : args.note;
      parts.push(`Note: "${preview}"`);
    }
    const text = parts.join(" ");
    return { content: [{ type: "text", text }] };
  } catch (err) {
    const msg =
      err instanceof WanderlogError
        ? err.toUserMessage()
        : `Unexpected error: ${(err as Error).message}`;
    return { content: [{ type: "text", text: msg }], isError: true };
  }
}

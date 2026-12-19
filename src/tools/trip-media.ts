import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AppContext } from "../context.js";
import type { Block, Section, TripPlan, ToolResult } from "../types.js";
import { isPlaceBlock, isChecklistBlock, isTransitBlock, isRentalCarBlock } from "../types.js";
import { WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import { blockLabel, sectionLabel } from "./block-ref.js";
import { checkedTrip } from "./collaboration.js";
import { findBlocksById } from "./bookings-shared.js";
import { inline } from "./expenses-shared.js";
import { submitOp } from "./shared.js";

const trip_key = z.string().trim().min(1);
export const listTripMediaInputSchema = {
  trip_key,
  page: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Page of up to 10 itinerary blocks. Starts at 1."),
};
export const updateTripMediaInputSchema = {
  trip_key,
  media_ref: z.string().min(1).describe("Current media reference from wanderlog_list_trip_media."),
  kind: z.enum(["photo", "attachment"]),
  action: z.enum(["move", "remove", "refresh"]),
  position: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Current 1-based position in this block's photos or attachments."),
  new_position: z.number().int().positive().optional().describe("New 1-based position for move."),
  confirm: z
    .literal(true)
    .optional()
    .describe("Confirm removing this reference from the itinerary."),
};
export const listTripMediaDescription =
  "List itinerary photos and attachments by block. Returns counts, attachment names where available, and a reference for editing. Does not download files.";
export const updateTripMediaDescription =
  "Move or remove one photo or attachment in an itinerary block. Removing a reference does not delete a stored file. Use refresh for place photos only to append missing Wanderlog suggestions. Read the media list again after changes.";

const ok = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const fail = (text: string): ToolResult => ({ isError: true, ...ok(text) });
function mediaOf(block: Block) {
  const photos = isPlaceBlock(block) ? block.imageKeys : undefined;
  const attachments = "attachments" in block ? block.attachments : undefined;
  if (
    (photos !== undefined &&
      (!Array.isArray(photos) || !photos.every((x) => typeof x === "string" && x))) ||
    (attachments !== undefined && !Array.isArray(attachments))
  )
    return undefined;
  return { photos: photos ?? [], attachments: attachments ?? [] };
}
// REST and ShareDB can serialize the same attachment properties in a different order.
function orderedKeys(_key: string, value: unknown): unknown {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const item = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(item)
        .sort()
        .map((key) => [key, item[key]]),
    );
  }
  return value;
}
function mediaTitle(block: Block) {
  return isChecklistBlock(block) ? `Checklist "${block.title || "Untitled"}"` : blockLabel(block);
}
function mediaTarget(trip: TripPlan, section: Section, block: Block, blockIndex: number) {
  return [
    trip.id,
    section.id,
    section.date,
    section.heading,
    blockIndex,
    block.id,
    block.type,
    isPlaceBlock(block) ? block.place.place_id : null,
    mediaTitle(block),
  ];
}
function records(trip: TripPlan) {
  let skipped = 0;
  const rows = trip.itinerary.sections.flatMap((section, sectionIndex) =>
    section.blocks.flatMap((block, blockIndex) => {
      if (
        !Number.isSafeInteger(block.id) ||
        !(
          isPlaceBlock(block) ||
          isChecklistBlock(block) ||
          isRentalCarBlock(block) ||
          isTransitBlock(block) ||
          block.type === "flight" ||
          block.type === "note"
        )
      )
        return [];
      const media = mediaOf(block);
      if (!media) {
        skipped++;
        return [];
      }
      if (!isPlaceBlock(block) && !media.attachments.length) return [];
      const label = inline(mediaTitle(block), 100);
      const target = mediaTarget(trip, section, block, blockIndex);
      // A concurrent reorder must invalidate positions even when the same number of files remains.
      const ref = createHash("sha256")
        .update(JSON.stringify([target, media], orderedKeys))
        .digest("hex")
        .slice(0, 24);
      return [
        {
          block,
          sectionIndex,
          blockIndex,
          label,
          target,
          section: sectionLabel(section),
          ref,
          ...media,
        },
      ];
    }),
  );
  return { rows, skipped };
}
function attachmentLabel(item: unknown) {
  if (item && typeof item === "object") {
    const x = item as Record<string, unknown>;
    for (const name of [x.fileName, x.filename, x.name, x.title]) {
      if (typeof name === "string" && name && !/[\\/:?]/.test(name)) return inline(name, 80);
    }
  }
  return "attachment";
}
export async function listTripMedia(
  ctx: AppContext,
  input: z.infer<z.ZodObject<typeof listTripMediaInputSchema>>,
): Promise<ToolResult> {
  try {
    const args = z.object(listTripMediaInputSchema).parse(input);
    const trip = await checkedTrip(ctx, args.trip_key, false);
    const { rows, skipped } = records(trip);
    const page = args.page ?? 1;
    const total = Math.max(1, Math.ceil(rows.length / 10));
    if (page > total) return fail(`Choose a page from 1 to ${total}.`);
    const lines = [`Itinerary media • page ${page}/${total}`];
    if (skipped)
      lines.push(`Skipped ${skipped} block(s) with unsupported media. Check them in Wanderlog.`);
    for (const row of rows.slice((page - 1) * 10, page * 10)) {
      lines.push(
        `${row.label} (${inline(row.section)}, block ${row.blockIndex + 1}) • media_ref ${row.ref} • photos ${row.photos.length} • attachments ${row.attachments.length}`,
      );
      row.attachments.forEach((item, i) => lines.push(`  ${i + 1}. ${attachmentLabel(item)}`));
    }
    if (!rows.length) lines.push("No places or attached files.");
    return ok(lines.join("\n"));
  } catch {
    return fail("Could not read itinerary media. Check the trip and your edit access.");
  }
}
function select(trip: TripPlan, ref: string) {
  const [row, other] = records(trip).rows.filter((x) => x.ref === ref);
  if (!row || other || findBlocksById(trip, row.block.id).length !== 1)
    throw new WanderlogValidationError(
      "Media selection changed or is ambiguous. Run wanderlog_list_trip_media again.",
    );
  return row;
}

export async function updateTripMedia(
  ctx: AppContext,
  input: z.infer<z.ZodObject<typeof updateTripMediaInputSchema>>,
): Promise<ToolResult> {
  const parsed = z.object(updateTripMediaInputSchema).safeParse(input);
  if (!parsed.success)
    return fail("Invalid media request. Use a current reference and 1-based positions.");
  const { trip_key, action, kind, media_ref, position, new_position, confirm } = parsed.data;
  if (
    action === "refresh"
      ? kind !== "photo" || position !== undefined || new_position !== undefined
      : !position || (action === "move" ? !new_position : new_position !== undefined || !confirm)
  )
    return fail(
      "Move needs both positions. Remove needs position and confirm: true. Refresh only takes photos without positions.",
    );
  try {
    const trip = await checkedTrip(ctx, trip_key, false);
    const source = select(trip, media_ref);
    let suggestions: string[] = [];
    if (action === "refresh") {
      if (!isPlaceBlock(source.block)) return fail("Only place photos can be refreshed.");
      suggestions = await ctx.rest.getPlacePhotos(source.block.place);
      if (!suggestions.length || !suggestions.every((s) => typeof s === "string" && s))
        return fail("No place photos returned. Nothing changed.");
    }
    return await submitOp(ctx, trip_key, async (entry, submit) => {
      const row = select(entry.snapshot, media_ref);
      const field = kind === "photo" ? "imageKeys" : "attachments";
      const list = field === "imageKeys" ? row.photos : row.attachments;
      const path = ["itinerary", "sections", row.sectionIndex, "blocks", row.blockIndex, field];
      const expected: unknown[] = structuredClone(list);
      const ops: Json0Op[] = [];
      if (action === "refresh") {
        const added = [...new Set(suggestions)].filter((key) => !row.photos.includes(key));
        if (!added.length) return ok("All available photos are already present.");
        if (!("imageKeys" in row.block)) ops.push({ p: path, oi: added });
        else added.forEach((li, i) => ops.push({ p: [...path, list.length + i], li }));
        expected.push(...added);
      } else {
        const index = position! - 1;
        if (index >= list.length || (new_position && new_position > list.length))
          return fail("Position outside the current media list.");
        const [item] = expected.splice(index, 1);
        if (action === "remove") ops.push({ p: [...path, index], ld: item });
        else {
          if (position === new_position) return ok("Already in that position.");
          expected.splice(new_position! - 1, 0, item);
          ops.push({ p: [...path, index], lm: new_position! - 1 });
        }
      }
      const saved = await submit(ops, { refreshOnVersionChange: true });
      const [updated, other] = findBlocksById(saved, row.block.id);
      // A note without attachments disappears from the media listing, so verify
      // its identity independently of the list's visibility filter.
      const section = updated && saved.itinerary.sections[updated.sectionIndex];
      if (
        !updated ||
        other ||
        !section ||
        !isDeepStrictEqual(
          mediaTarget(saved, section, updated.block, updated.blockIndex),
          row.target,
        ) ||
        !isDeepStrictEqual(
          mediaOf(updated.block)?.[kind === "photo" ? "photos" : "attachments"],
          expected,
        )
      )
        return fail("Media write could not be verified. Inspect the block before retrying.");
      return ok(
        `Updated ${row.label}. Remaining ${kind} count: ${expected.length}. List media again for the new reference.`,
      );
    });
  } catch (err) {
    return fail(
      err instanceof WanderlogValidationError
        ? err.message
        : "Could not verify the media update. Inspect the itinerary before retrying.",
    );
  }
}

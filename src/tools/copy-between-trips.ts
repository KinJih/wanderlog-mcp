import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AppContext } from "../context.js";
import type { Json0Op } from "../ot/apply.js";
import { WanderlogError } from "../errors.js";
import { resolveListedDay } from "../resolvers/day.js";
import {
  isChecklistBlock,
  isPlaceBlock,
  type Block,
  type TripPlan,
  type ToolResult,
} from "../types.js";
import { resolvePlaceRef } from "../resolvers/place-ref.js";
import { resolveOrganizationTarget } from "./organization-shared.js";
import { assertCredentialFree } from "./trip-backup.js";
import { runWithPreview } from "./preview.js";
import {
  createIdAllocator,
  isValidDate,
  localClockMinutes,
  requireUserId,
  resolveListRef,
  submitOp,
} from "./shared.js";

const ref = z.string().trim().min(1);
const mapping = z.strictObject({
  source_day: ref.optional(),
  source_section: ref.optional(),
  place_ref: ref
    .optional()
    .describe("One place in the selected source, otherwise copy all blocks."),
  target_day: ref.optional(),
  target_section: ref.optional(),
  new_section: ref
    .max(200)
    .optional()
    .describe("Clone a complete source list under this new unique heading."),
});
export const copyBetweenTripsInputSchema = z.strictObject({
  trip_key: ref.describe("Destination trip. Its members may see all copied details."),
  source_trip_key: ref.describe("Different, read-only source trip."),
  items: z.array(mapping).min(1).max(50),
  preview: z.boolean().optional(),
  preview_token: ref.optional(),
});
type Args = z.infer<typeof copyBetweenTripsInputSchema>;
export const copyBetweenTripsDescription =
  "Preview copying places, notes and checklists across trips. Each item selects one source day or list and one destination day, existing list (append), or new list. Up to 500 blocks. Includes notes and media references visible to the destination audience. Rejects bookings. Confirm with preview false and the preview_token.";
function invalid(): never {
  throw new Error("Invalid copy plan");
}

function resolve(trip: TripPlan, day?: string, section?: string) {
  if (!!day === !!section) invalid();
  const sections = trip.itinerary.sections;
  const target = day
    ? resolveListedDay(trip, day)
    : resolveOrganizationTarget(trip, { section }).section;
  if (
    !Number.isSafeInteger(target.id) ||
    sections.filter((s) => s.id === target.id).length !== 1 ||
    target.type !== "normal" ||
    (day
      ? !target.date || !isValidDate(target.date)
      : target.mode !== "placeList" || target.date != null)
  )
    invalid();
  return { section: target, index: sections.indexOf(target) };
}

function copyBlock(block: Block, next: () => number, from: string | null, to: string | null) {
  const copy = structuredClone(block);
  copy.id = next();
  if (isChecklistBlock(copy)) {
    if (!Array.isArray(copy.items)) invalid();
    for (const item of copy.items) item.id = next();
  } else if (isPlaceBlock(copy)) {
    if (copy.hotel || !copy.place.name) invalid();
    for (const field of ["startTime", "endTime"] as const) {
      const value = copy[field];
      if (value == null) continue;
      if (localClockMinutes(value) === undefined) invalid();
      if (from && to && /^\d{4}-/.test(value)) {
        const date = value.slice(0, 10);
        if (!isValidDate(date)) invalid();
        const mapped = new Date(Date.parse(date) + Date.parse(to) - Date.parse(from))
          .toISOString()
          .split("T")[0]!;
        if (!isValidDate(mapped)) invalid();
        copy[field] = mapped + value.slice(10);
      }
    }
  } else if (copy.type !== "note") invalid();
  return copy;
}

// Authorship and votes belong to the source audience. Walk only cloned
// insertions, including list metadata, checklist items and media references.
function resetMembership(value: unknown, userId: number) {
  if (!value || typeof value !== "object") return;
  for (const [field, child] of Object.entries(value)) {
    if (field === "addedBy") Reflect.set(value, field, { type: "user", userId });
    else if (field === "upvotedBy") Reflect.set(value, field, []);
    else resetMembership(child, userId);
  }
}

function plan(source: TripPlan, dest: TripPlan, args: Args, userId: number) {
  if (
    source.key !== args.source_trip_key ||
    dest.key !== args.trip_key ||
    !Number.isSafeInteger(source.id) ||
    !Number.isSafeInteger(dest.id) ||
    source.id === dest.id
  )
    invalid();
  const sections = dest.itinerary.sections;
  const next = createIdAllocator({
    ...dest,
    itinerary: { ...dest.itinerary, sections: [...sections, ...source.itinerary.sections] },
  });
  const ops: Json0Op[] = [];
  const expected = structuredClone(dest);
  const added = expected.itinerary.sections;
  let count = 0;
  for (const item of args.items) {
    const origin = resolve(source, item.source_day, item.source_section);
    let blocks = origin.section.blocks;
    if (item.place_ref) {
      // Keep listed day numbers intact for compound references while scoping ordinals.
      const scoped = source.itinerary.sections.map((section) =>
        section === origin.section ? section : { ...section, blocks: [] },
      );
      const match = resolvePlaceRef(
        { ...source, itinerary: { ...source.itinerary, sections: scoped } },
        item.place_ref,
        { checkOrdinalNames: true },
      );
      if (match.kind !== "unique" || !isPlaceBlock(match.match.block)) invalid();
      blocks = [match.match.block];
    }
    count += blocks.length;
    if (count > 500) invalid();
    if (item.new_section) {
      if (
        item.target_day ||
        item.target_section ||
        !item.source_section ||
        item.place_ref ||
        /^(places|places to visit)$/i.test(item.new_section) ||
        resolveListRef(expected, item.new_section, { allowPartial: false }).kind !== "none"
      )
        invalid();
      const copy = structuredClone(origin.section);
      copy.id = next();
      copy.heading = item.new_section;
      copy.blocks = blocks.map((b) => copyBlock(b, next, null, null));
      ops.push({ p: ["itinerary", "sections", added.length], li: copy });
      added.push(copy);
    } else {
      if (!blocks.length) invalid();
      const target = resolve(dest, item.target_day, item.target_section);
      const saved = added[target.index]!;
      for (const block of blocks) {
        const li = copyBlock(block, next, origin.section.date, saved.date);
        ops.push({ p: ["itinerary", "sections", target.index, "blocks", saved.blocks.length], li });
        saved.blocks.push(li);
      }
    }
  }
  for (const op of ops) resetMembership(op.li, userId);
  // Never transfer trip access credentials, including links embedded in rich text.
  const payload = JSON.stringify(ops, (name, value: unknown) => {
    if (/^(tripKey|confirmationNumber|travelerNames)$/i.test(name)) invalid();
    if (typeof value === "string" && /wanderlog\.com\/(view|plan)\//i.test(value)) invalid();
    return value;
  });
  if (Buffer.byteLength(payload) > 2_000_000) invalid();
  return { ops, added, count };
}

function failure(): ToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: "Could not verify the copy. Check both trips, mappings and block types before retrying.",
      },
    ],
  };
}

export async function copyBetweenTrips(ctx: AppContext, input: Args): Promise<ToolResult> {
  try {
    const userId = requireUserId(ctx);
    const args = copyBetweenTripsInputSchema.parse(input);
    if (args.source_trip_key === args.trip_key) invalid();
    const entry = await ctx.tripCache.getEntry(args.source_trip_key);
    const { snapshot, version } = entry;
    return await runWithPreview(
      ctx,
      "wanderlog_copy_between_trips",
      { ...args, preview: args.preview ?? true, sourceVersion: version, source: snapshot },
      async () => {
        try {
          const count = await submitOp(ctx, args.trip_key, async (dest, submit) => {
            function checkSource() {
              if (
                !entry.client.isSubscribed ||
                entry.version !== version ||
                entry.client.version !== version ||
                entry.snapshot !== snapshot
              )
                throw new WanderlogError("Source changed. Preview again.", "stale_target");
            }
            checkSource();
            const result = plan(snapshot, dest.snapshot, args, userId);
            assertCredentialFree(ctx, result.ops, snapshot);
            assertCredentialFree(ctx, result.ops, dest.snapshot);
            const saved = await submit(result.ops, {
              refreshOnVersionChange: true,
              beforeAttempt: checkSource,
            });
            if (!isDeepStrictEqual(saved.itinerary.sections, result.added)) invalid();
            return result.count;
          });
          return {
            content: [
              {
                type: "text",
                text: `Copied ${count} block(s) across ${args.items.length} mapping(s). Source unchanged.`,
              },
            ],
          };
        } catch {
          return failure();
        }
      },
    );
  } catch {
    return failure();
  }
}

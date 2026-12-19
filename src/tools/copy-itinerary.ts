import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import { resolveListedDay } from "../resolvers/day.js";
import {
  isChecklistBlock,
  isPlaceBlock,
  type Block,
  type Section,
  type TripPlan,
  type ToolResult,
} from "../types.js";
import {
  findBlockCandidates,
  parseNoteRef,
  pickUniqueBlock,
  positionIndex,
  sectionLabel,
  NOTE_REF_HINT,
} from "./block-ref.js";
import { generateBlockId, submitOp, isSystemSection } from "./shared.js";
import { resolveOrganizationTarget } from "./organization-shared.js";
import { findBlocksById } from "./bookings-shared.js";

const ref = z.string().trim().min(1);
const base = {
  trip_key: ref,
  position: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Insert at this 1-based block position. Defaults to appending."),
};
export const copyDayInputSchema = {
  ...base,
  source_day: ref.describe("Day number or unique date to copy."),
  target_day: ref.describe("A different day in the same trip."),
};
export const copyBlockInputSchema = {
  ...base,
  block: ref.describe("Place name or standalone note. " + NOTE_REF_HINT),
  source_day: ref.optional().describe("Optional day to narrow the source search."),
  target_day: ref.optional().describe("Destination day number or unique date."),
  target_section: ref.optional().describe("Destination list name, instead of target_day."),
};
export const copyDayDescription =
  "Copy a day's ordered places, standalone notes and checklists to another day in one operation. Keep existing blocks, dates and day settings. Reject the whole copy if it contains bookings or unsupported blocks.";
export const copyBlockDescription =
  "Copy a place or standalone note, keeping times, text and attachments. Specify exactly one target_day or target_section in the same trip. Expenses are not duplicated.";

type DayArgs = z.infer<z.ZodObject<typeof copyDayInputSchema>>;
type BlockArgs = z.infer<z.ZodObject<typeof copyBlockInputSchema>>;

function day(trip: TripPlan, ref: string) {
  const section = resolveListedDay(trip, ref);
  if (section.type !== "normal")
    throw new WanderlogValidationError("Choose a normal itinerary day.");
  return section;
}
function destination(trip: TripPlan, args: DayArgs | BlockArgs) {
  if (!("block" in args)) return day(trip, args.target_day);
  if (!!args.target_day === !!args.target_section)
    throw new WanderlogValidationError("Provide exactly one target_day or target_section.");
  if (args.target_day) return day(trip, args.target_day);
  const list = resolveOrganizationTarget(trip, { section: args.target_section }).section;
  if (list.type !== "normal" || list.mode !== "placeList")
    throw new WanderlogValidationError("Choose a normal place list.");
  return list;
}
function plan(trip: TripPlan, args: DayArgs | BlockArgs): { blocks: Block[]; target: Section } {
  const target = destination(trip, args);
  if (!("block" in args)) {
    const source = day(trip, args.source_day);

    if (source === target) throw new WanderlogValidationError("Choose two different days.");
    if (!source.blocks.length)
      throw new WanderlogValidationError("The source day has no blocks to copy.");
    return { blocks: source.blocks, target };
  }
  const source = args.source_day ? day(trip, args.source_day) : undefined;
  // Keep all day numbers stable while resolving ordinals within the chosen day.
  const scope = source
    ? {
        ...trip,
        itinerary: {
          ...trip.itinerary,
          sections: trip.itinerary.sections.map((section) =>
            section === source ? section : { ...section, blocks: [] },
          ),
        },
      }
    : trip;
  const matches = findBlockCandidates(scope, args.block);
  const match = pickUniqueBlock(trip, args.block, "source", matches);
  if (
    isSystemSection(match.section) ||
    (match.block.type === "note" && !parseNoteRef(args.block)) ||
    (!isPlaceBlock(match.block) && match.block.type !== "note")
  )
    throw new WanderlogValidationError("Choose a place or standalone note without a booking.");
  return { blocks: [match.block], target };
}

function cloneBlocks(trip: TripPlan, source: Block[]) {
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
  const nextId = () => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const id = generateBlockId();
      if (!used.has(id)) {
        used.add(id);
        return id;
      }
    }
    throw new WanderlogValidationError("Could not allocate independent IDs. No changes made.");
  };
  return source.map((block) => {
    const copy = structuredClone(block);
    if (isChecklistBlock(copy)) {
      for (const item of copy.items) item.id = nextId();
    } else if (copy.type !== "note" && (!isPlaceBlock(copy) || copy.hotel)) {
      throw new WanderlogValidationError(
        "A block is a booking or unsupported type. Nothing copied.",
      );
    }
    copy.id = nextId();
    return copy;
  });
}
async function insertCopies(ctx: AppContext, args: DayArgs | BlockArgs) {
  const text = await submitOp(ctx, args.trip_key, async (entry, submit) => {
    const trip = entry.snapshot;
    const { blocks, target } = plan(trip, args);
    const sections = trip.itinerary.sections;
    if (!Number.isSafeInteger(target.id) || sections.filter((s) => s.id === target.id).length !== 1)
      throw new WanderlogValidationError("Cannot uniquely identify the destination.");
    const index = sections.indexOf(target);
    const label = sectionLabel(target);
    const offset =
      args.position === undefined
        ? target.blocks.length
        : positionIndex(args.position, target.blocks.length, label);
    const copies = cloneBlocks(trip, blocks);
    const ops = copies.map((li, i) => ({
      p: ["itinerary", "sections", index, "blocks", offset + i],
      li,
    }));
    const saved = await submit(ops, { refreshOnVersionChange: true });
    let resolved: Section | undefined;
    try {
      resolved = destination(saved, args);
    } catch {
      // A newly ambiguous or removed destination is an unverified write.
    }
    const [dest, other] = saved.itinerary.sections.filter((s) => s.id === target.id);
    if (
      !dest ||
      resolved !== dest ||
      dest.date !== target.date ||
      other ||
      copies.some(
        (block, i) =>
          !isDeepStrictEqual(dest.blocks[offset + i], block) ||
          findBlocksById(saved, block.id).length !== 1,
      )
    ) {
      throw new WanderlogError(
        "Could not verify the copies or their order. Check the destination before retrying.",
        "write_saved_unverified",
      );
    }
    return `Copied ${copies.length} block(s) to ${label} starting at position ${offset + 1}. Originals unchanged.`;
  });
  return { content: [{ type: "text" as const, text }] };
}

async function copy(
  ctx: AppContext,
  parsed: z.ZodSafeParseResult<DayArgs | BlockArgs>,
): Promise<ToolResult> {
  try {
    if (!parsed.success) throw new WanderlogValidationError(parsed.error.issues[0]!.message);
    return await insertCopies(ctx, parsed.data);
  } catch (err) {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text:
            err instanceof WanderlogError
              ? err.toUserMessage()
              : "Could not verify the copy. Inspect the trip before retrying.",
        },
      ],
    };
  }
}
export function copyBlock(ctx: AppContext, args: BlockArgs) {
  return copy(ctx, z.object(copyBlockInputSchema).safeParse(args));
}
export function copyDay(ctx: AppContext, args: DayArgs) {
  return copy(ctx, z.object(copyDayInputSchema).safeParse(args));
}

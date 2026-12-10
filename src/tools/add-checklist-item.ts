import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogNotFoundError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import { isChecklistBlock, type TripPlan } from "../types.js";
import { resolveSectionIndices, setChecklistItemInputSchema } from "./set-checklist-item.js";
import { buildChecklistItem, describeSection, submitOp } from "./shared.js";

export const addChecklistItemInputSchema = {
  trip_key: setChecklistItemInputSchema.trip_key,
  items: z
    .array(z.string().min(1))
    .min(1)
    .describe("Each string is appended as one unchecked item, in the order provided."),
  checklist: z
    .string()
    .min(1)
    .optional()
    .describe("Optional case-insensitive substring of the checklist title (e.g. 'Packing')."),
  day: setChecklistItemInputSchema.day,
  section: setChecklistItemInputSchema.section,
};

export const addChecklistItemDescription = `
Appends one or more unchecked items to the end of an existing checklist in a Wanderlog trip.
If several checklists match, the tool returns candidates to narrow with 'checklist', 'day' or
'section'. Use wanderlog_add_checklist to create a new checklist.
`.trim();

type Args = z.infer<z.ZodObject<typeof addChecklistItemInputSchema>>;

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 60 ? `${flat.slice(0, 57)}…` : flat;
}

type ChecklistTarget = {
  sectionIndex: number;
  blockIndex: number;
  location: string;
  checklistTitle: string;
  itemCount: number;
};

export function findChecklistTargets(
  trip: TripPlan,
  args: Pick<Args, "checklist" | "day" | "section">,
): ChecklistTarget[] {
  const titleQuery = args.checklist?.toLowerCase();
  const targets: ChecklistTarget[] = [];

  for (const sectionIndex of resolveSectionIndices(trip, args)) {
    const section = trip.itinerary.sections[sectionIndex]!;
    section.blocks.forEach((block, blockIndex) => {
      if (!isChecklistBlock(block)) return;
      const title = block.title ?? "";
      if (titleQuery && !title.toLowerCase().includes(titleQuery)) return;
      targets.push({
        sectionIndex,
        blockIndex,
        location: oneLine(describeSection(section)),
        checklistTitle: oneLine(title),
        itemCount: block.items.length,
      });
    });
  }
  return targets;
}

export async function addChecklistItem(
  ctx: AppContext,
  args: Args,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  try {
    const { target, tripTitle } = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const targets = findChecklistTargets(trip, args);
      if (targets.length === 0) {
        throw new WanderlogNotFoundError("Checklist", args.checklist ?? "checklist");
      }
      if (targets.length > 1) {
        const candidates = targets
          .slice(0, 5)
          .map(
            (target, index) =>
              `  ${index + 1}. ${target.checklistTitle ? `"${target.checklistTitle}"` : "(untitled)"} in ${target.location} (${target.itemCount} ${target.itemCount === 1 ? "item" : "items"})`,
          )
          .join("\n");
        const suffix = targets.length > 5 ? `\n  (${targets.length - 5} more…)` : "";
        throw new WanderlogValidationError(
          `Found ${targets.length} matching checklists.\n${candidates}${suffix}\n\nCall again with 'checklist', 'day' or 'section' to narrow the search.`,
        );
      }

      const target = targets[0]!;
      const ops: Json0Op[] = args.items.map((text, index) => ({
        p: [
          "itinerary",
          "sections",
          target.sectionIndex,
          "blocks",
          target.blockIndex,
          "items",
          target.itemCount + index,
        ],
        li: buildChecklistItem(text),
      }));
      await submit(ops);
      return { target, tripTitle: trip.title };
    });

    const count = args.items.length;
    const total = target.itemCount + count;
    const title = target.checklistTitle || "(untitled)";
    const text = `Added ${count} ${count === 1 ? "item" : "items"} to the "${title}" checklist in ${target.location} of "${tripTitle}" (it now has ${total} ${total === 1 ? "item" : "items"}).`;
    return { content: [{ type: "text", text }] };
  } catch (err) {
    const msg =
      err instanceof WanderlogError
        ? err.toUserMessage()
        : `Unexpected error: ${(err as Error).message}`;
    return { content: [{ type: "text", text: msg }], isError: true };
  }
}

import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import { collapseWhitespace } from "../rich-text.js";
import { isChecklistBlock } from "../types.js";
import { findBlocksById } from "./bookings-shared.js";
import { validatePosition } from "./organization-shared.js";
import { selectChecklist, removeChecklistInputSchema } from "./remove-checklist.js";
import { extractDeltaText } from "./remove-note.js";
import { submitOp } from "./shared.js";

export const removeChecklistItemInputSchema = {
  ...removeChecklistInputSchema,
  item: z
    .string()
    .trim()
    .min(1)
    .describe(
      "Exact visible item text, ignoring case and treating runs of whitespace as one space.",
    ),
  item_position: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Current 1-based item position. Use to distinguish duplicate text. The text must also match.",
    ),
};
export const reorderChecklistItemsInputSchema = {
  ...removeChecklistItemInputSchema,
  position: z.number().int().positive().describe("New 1-based position within the same checklist."),
};
export const removeChecklistItemDescription =
  "Remove one item from a checklist by exact text. Keeps the checklist even when empty.";
export const reorderChecklistItemsDescription =
  "Move one item within a checklist, keeping its check state and formatting. Select the checklist by title or id:<blockId>.";

type Args = z.infer<z.ZodObject<typeof removeChecklistItemInputSchema>>;
type MoveArgs = z.infer<z.ZodObject<typeof reorderChecklistItemsInputSchema>>;

export function removeChecklistItem(ctx: AppContext, args: Args) {
  return changeItem(ctx, args, { type: "remove" });
}
export function reorderChecklistItems(ctx: AppContext, args: MoveArgs) {
  return changeItem(ctx, args, { type: "move", position: args.position });
}

async function changeItem(
  ctx: AppContext,
  args: Args,
  action: { type: "remove" } | { type: "move"; position: number },
) {
  try {
    const text = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const { block, sectionIndex, blockIndex } = selectChecklist(entry.snapshot, args);
      const query = collapseWhitespace(args.item).toLowerCase();
      const matches = block.items.flatMap((item, i) =>
        query &&
        collapseWhitespace(extractDeltaText(item.text)).toLowerCase() === query &&
        (args.item_position === undefined || args.item_position === i + 1)
          ? [i]
          : [],
      );
      if (!matches.length)
        throw new WanderlogValidationError(
          "No item matches the exact text and specified position.",
        );
      if (matches.length > 1)
        throw new WanderlogValidationError(
          `Multiple items match. Specify item_position (${matches.map((i) => i + 1).join(", ")}).`,
        );
      const index = matches[0]!;
      const item = block.items[index]!;
      if (
        !Number.isSafeInteger(item.id) ||
        block.items.some((other, i) => i !== index && other.id === item.id)
      )
        throw new WanderlogValidationError("Checklist item ID is missing or duplicated.");
      const p = ["itinerary", "sections", sectionIndex, "blocks", blockIndex, "items", index];
      if (action.type === "move") {
        validatePosition(action.position, block.items.length, "Item position");
        if (index === action.position - 1) return "Item already at that position. No change made.";
      }
      const saved = await submit(
        [action.type === "remove" ? { p, ld: item } : { p, lm: action.position - 1 }],
        { refreshOnVersionChange: true },
      );
      const [match, duplicate] = findBlocksById(saved, block.id);
      const current = duplicate ? undefined : match?.block;
      if (
        !current ||
        !isChecklistBlock(current) ||
        (action.type === "remove"
          ? current.items.some((i) => i.id === item.id)
          : current.items[action.position - 1]?.id !== item.id)
      )
        throw new WanderlogError(
          "Checklist item change could not be verified. Re-read the trip before retrying.",
          "stale_target",
        );
      return action.type === "remove"
        ? `Removed checklist item #${index + 1}.`
        : `Moved checklist item #${index + 1} to #${action.position}.`;
    });
    return { content: [{ type: "text" as const, text }] };
  } catch (err) {
    const text =
      err instanceof WanderlogError ? err.toUserMessage() : "Could not change the checklist item.";
    return { content: [{ type: "text" as const, text }], isError: true };
  }
}

// Adapted from lgf2111/wanderlog-mcp commit 796ee53 (MIT).
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import { resolveListedDay } from "../resolvers/day.js";
import { isChecklistBlock, type ChecklistBlock, type Section, type TripPlan } from "../types.js";
import { sectionLabel } from "./block-ref.js";
import { removeNoteInputSchema } from "./remove-note.js";
import { submitOp } from "./shared.js";

export const removeChecklistInputSchema = {
  trip_key: removeNoteInputSchema.trip_key,
  checklist: z
    .string()
    .min(1)
    .describe("Exact checklist title (case-insensitive) or id:<blockId>."),
  day: removeNoteInputSchema.day,
};

export const removeChecklistDescription =
  "Deletes an entire checklist and all its items. Only a unique title or block ID matches. Use id:<blockId> for untitled checklists or duplicate titles.";

type Args = z.infer<z.ZodObject<typeof removeChecklistInputSchema>>;
type Candidate = {
  section: Section;
  sectionIndex: number;
  block: ChecklistBlock;
  blockIndex: number;
};

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 60 ? `${flat.slice(0, 57)}…` : flat;
}

function describeChecklist({ block, section }: Candidate): string {
  const title = oneLine(block.title ?? "");
  return `${title ? `"${title}"` : "(untitled)"} (id:${block.id}) — ${oneLine(sectionLabel(section))}`;
}

export function selectChecklist(trip: TripPlan, args: Args): Candidate {
  const day = args.day === undefined ? undefined : resolveListedDay(trip, args.day);
  const candidates: Candidate[] = [];
  trip.itinerary.sections.forEach((section, sectionIndex) => {
    if (day && section !== day) return;
    section.blocks.forEach((block, blockIndex) => {
      if (isChecklistBlock(block)) candidates.push({ section, sectionIndex, block, blockIndex });
    });
  });

  const ref = args.checklist.trim();
  const query = ref.toLowerCase();
  const titleMatches = candidates.filter(
    ({ block }) => query !== "" && block.title?.trim().toLowerCase() === query,
  );
  let matches = titleMatches;
  if (query.startsWith("id:")) {
    const id = Number(/^id:(0|[1-9]\d*)$/i.exec(ref)?.[1]);
    if (!Number.isSafeInteger(id)) {
      throw new WanderlogValidationError(
        "Invalid checklist ID. Use id:<blockId> with a nonnegative safe integer and no leading zeros.",
      );
    }
    if (titleMatches.some(({ block }) => block.id !== id)) {
      throw new WanderlogValidationError(
        "This reference also matches a checklist title. Titles beginning with id: cannot be selected by title.",
        "Use the checklist's actual id:<blockId> or narrow the search by day.",
      );
    }
    matches = candidates.filter(({ block }) => block.id === id);
  }
  if (!matches.length) {
    const list = candidates.map(describeChecklist).join("\n") || "(none)";
    throw new WanderlogError(
      `Checklist "${oneLine(ref)}" not found. Available checklists:\n${list}`,
      "not_found",
    );
  }
  if (matches.length > 1) {
    throw new WanderlogValidationError(
      `Checklist "${oneLine(ref)}" is ambiguous:\n${matches.map(describeChecklist).join("\n")}`,
      "Retry with a unique id:<blockId> or narrow the search by day.",
    );
  }
  const match = matches[0]!;
  const id = match.block.id;
  if (!Number.isSafeInteger(id) || id < 0) {
    throw new WanderlogValidationError("The selected checklist has an invalid block ID.");
  }
  if (
    trip.itinerary.sections.some((section, sectionIndex) =>
      section.blocks.some(
        (block, blockIndex) =>
          block.id === id &&
          (sectionIndex !== match.sectionIndex || blockIndex !== match.blockIndex),
      ),
    )
  ) {
    throw new WanderlogValidationError(
      "The selected checklist shares its block ID with another block in this trip.",
    );
  }
  return match;
}

export async function removeChecklist(
  ctx: AppContext,
  args: Args,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  try {
    const text = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const match = selectChecklist(entry.snapshot, args);
      const { sectionIndex, blockIndex, block } = match;
      await submit([
        { p: ["itinerary", "sections", sectionIndex, "blocks", blockIndex], ld: block },
      ]);
      if (
        entry.snapshot.itinerary.sections.some((section) =>
          section.blocks.some((candidate) => candidate.id === block.id),
        )
      ) {
        throw new WanderlogError("Removed checklist is still present", "stale_target");
      }
      return `Removed checklist ${describeChecklist(match)} from "${entry.snapshot.title}".`;
    });
    return { content: [{ type: "text", text }] };
  } catch (err) {
    const msg =
      err instanceof WanderlogError
        ? err.toUserMessage()
        : `Unexpected error: ${(err as Error).message}`;
    return { content: [{ type: "text", text: msg }], isError: true };
  }
}

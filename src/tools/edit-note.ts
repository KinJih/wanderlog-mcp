import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogNotFoundError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import type { NoteBlock, QuillDelta, TripPlan } from "../types.js";
import { isChecklistBlock, isPlaceBlock } from "../types.js";
import { markdownToDelta } from "../rich-text.js";
import { describeSection, submitOp } from "./shared.js";
import { extractDeltaText } from "./remove-note.js";
import { resolveSectionIndices } from "./set-checklist-item.js";

const editNoteTargetSchema = z.enum(["note", "place_note", "checklist_title", "checklist_item"]);

export const editNoteInputSchema = {
  trip_key: z.string().min(1).describe("The trip to edit."),
  old_text: z
    .string()
    .min(1)
    .describe(
      "Substring to find and replace (case-insensitive). Matches the visible text, without Markdown markers.",
    ),
  new_text: z
    .string()
    .describe(
      "Replacement text. Supports inline Markdown: **bold**, _italic_, ~~strike~~, <u>underline</u> and [label](https://…) links. To change list formatting, rewrite the whole note instead.",
    ),
  day: z
    .string()
    .optional()
    .describe(
      "Optional day to search. Accepts 'day 2', 'May 4', or ISO '2026-05-04'. If 'section' is also provided, the section takes precedence.",
    ),
  section: z.string().min(1).optional().describe("Optional list or section name to search."),
  checklist: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Case-insensitive substring of a checklist title. Searches only matching checklists.",
    ),
  target: editNoteTargetSchema
    .optional()
    .describe(
      "Limit the search to freestanding notes, place annotations, checklist titles, or checklist items.",
    ),
};

export const editNoteDescription = `
Edits note content in a Wanderlog trip by finding and replacing a substring.

Searches across freestanding notes, place annotations, and checklist titles and items.
The match is case-insensitive. If exactly one match is found, the replacement is made in place.
If no matches are found, an error is returned. If multiple matches are found, a numbered list
of previews with locations is returned. Retry with a more specific substring or narrow the search
with 'target' (text kind), 'checklist' (title substring), 'section' (list name) or 'day'.

'section' takes precedence over 'day'. The 'checklist' filter searches only checklist titles and items.
To rename a checklist, use old_text = 'Packing list', new_text = 'Travel essentials' and
target = 'checklist_title'. Add 'checklist' or 'section' if needed to identify the title.
`.trim();

type TargetKind = z.infer<typeof editNoteTargetSchema>;

type EditFilters = {
  day?: string;
  section?: string;
  checklist?: string;
  target?: TargetKind;
};

type Args = EditFilters & {
  trip_key: string;
  old_text: string;
  new_text: string;
};

type RichTextTarget = {
  kind: "rich-text";
  targetKind: Exclude<TargetKind, "checklist_title">;
  label: string;
  preview: string;
  sectionIndex: number;
  blockIndex: number;
  fieldPath: (string | number)[];
  offset: number;
  matchedLen: number;
  crossesBoundary: boolean;
};

type PlainTarget = {
  kind: "plain";
  targetKind: "checklist_title";
  label: string;
  preview: string;
  sectionIndex: number;
  blockIndex: number;
  fieldPath: (string | number)[];
  oldValue: string;
  offset: number;
  matchedLen: number;
};

export type EditTarget = RichTextTarget | PlainTarget;

function previewText(text: string): string {
  const flat = text.replace(/\n/g, " ").trim();
  return flat.length > 60 ? `${flat.slice(0, 57)}…` : flat;
}

function matchInDelta(
  delta: QuillDelta | undefined,
  query: string,
): { offset: number; matchedLen: number; crossesBoundary: boolean } | null {
  const ops = delta?.ops ?? [];
  const lowerQuery = query.toLowerCase();
  const boundaries: number[] = [];
  let plainText = "";
  for (const op of ops) {
    boundaries.push(plainText.length);
    plainText += typeof op.insert === "string" ? op.insert : "";
  }
  const lowerText = plainText.toLowerCase();
  const matchStart = lowerText.indexOf(lowerQuery);
  if (matchStart === -1) return null;
  const matchEnd = matchStart + lowerQuery.length;
  const crossesBoundary = boundaries.some((b) => b > matchStart && b < matchEnd);
  return { offset: matchStart, matchedLen: lowerQuery.length, crossesBoundary };
}

export function findEditTargets(
  trip: TripPlan,
  query: string,
  filter: EditFilters | string = {},
): EditTarget[] {
  const filters = typeof filter === "string" ? { day: filter } : filter;
  const sections = trip.itinerary.sections;
  const targets: EditTarget[] = [];
  const lowerQuery = query.toLowerCase();
  const titleQuery = filters.checklist?.toLowerCase();
  const targetKind = filters.target;

  for (const si of resolveSectionIndices(trip, filters)) {
    const section = sections[si]!;
    const location = describeSection(section).replace(/\s+/g, " ").trim().slice(0, 60);
    for (let bi = 0; bi < section.blocks.length; bi++) {
      const block = section.blocks[bi]!;
      const blockBase: (string | number)[] = ["itinerary", "sections", si, "blocks", bi];

      if (block.type === "note") {
        if (titleQuery !== undefined || (targetKind && targetKind !== "note")) continue;
        const delta = (block as NoteBlock).text;
        const m = matchInDelta(delta, query);
        if (m) {
          targets.push({
            kind: "rich-text",
            targetKind: "note",
            label: "note",
            preview: `Note: "${previewText(extractDeltaText(delta))}" (in ${location})`,
            sectionIndex: si,
            blockIndex: bi,
            fieldPath: [...blockBase, "text"],
            offset: m.offset,
            matchedLen: m.matchedLen,
            crossesBoundary: m.crossesBoundary,
          });
        }
      } else if (isPlaceBlock(block)) {
        if (titleQuery !== undefined || (targetKind && targetKind !== "place_note")) continue;
        const delta = block.text;
        if (delta) {
          const m = matchInDelta(delta, query);
          if (m) {
            targets.push({
              kind: "rich-text",
              targetKind: "place_note",
              label: `"${block.place.name}" annotation`,
              preview: `"${block.place.name}" annotation: "${previewText(extractDeltaText(delta))}" (in ${location})`,
              sectionIndex: si,
              blockIndex: bi,
              fieldPath: [...blockBase, "text"],
              offset: m.offset,
              matchedLen: m.matchedLen,
              crossesBoundary: m.crossesBoundary,
            });
          }
        }
      } else if (isChecklistBlock(block)) {
        const title = block.title ?? "";
        const lowerTitle = title.toLowerCase();
        if (titleQuery !== undefined && !lowerTitle.includes(titleQuery)) continue;
        // Checklist title (plain string)
        const offset = lowerTitle.indexOf(lowerQuery);
        if ((!targetKind || targetKind === "checklist_title") && title && offset !== -1) {
          targets.push({
            kind: "plain",
            targetKind: "checklist_title",
            label: "checklist title",
            preview: `Checklist title: "${previewText(title)}" (in ${location})`,
            sectionIndex: si,
            blockIndex: bi,
            fieldPath: [...blockBase, "title"],
            oldValue: title,
            offset,
            matchedLen: query.length,
          });
        }
        // Checklist items
        if (targetKind && targetKind !== "checklist_item") continue;
        for (let ii = 0; ii < block.items.length; ii++) {
          const item = block.items[ii]!;
          const m = matchInDelta(item.text, query);
          if (m) {
            targets.push({
              kind: "rich-text",
              targetKind: "checklist_item",
              label: "checklist item",
              preview: `Checklist item: "${previewText(extractDeltaText(item.text))}" (in ${previewText(title) ? `"${previewText(title)}" checklist, ` : "checklist, "}${location})`,
              sectionIndex: si,
              blockIndex: bi,
              fieldPath: [...blockBase, "items", ii, "text"],
              offset: m.offset,
              matchedLen: m.matchedLen,
              crossesBoundary: m.crossesBoundary,
            });
          }
        }
      }
    }
  }

  return targets;
}

export async function editNote(
  ctx: AppContext,
  args: Args,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  try {
    const result = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const targets = findEditTargets(trip, args.old_text, args);
      if (targets.length === 0) {
        throw new WanderlogNotFoundError("Note", args.old_text);
      }
      if (targets.length > 1) {
        const lines = targets
          .slice(0, 5)
          .map((target, index) => `  ${index + 1}. ${target.preview}`)
          .join("\n");
        const suffix = targets.length > 5 ? `\n  (${targets.length - 5} more…)` : "";
        const hint = targets.some((target) => target.targetKind !== targets[0]!.targetKind)
          ? " Narrow with 'target', 'section' or 'checklist'."
          : "";
        return {
          response: {
            content: [
              {
                type: "text" as const,
                text: `"${args.old_text}" matches ${targets.length} notes:\n${lines}${suffix}\n\nCall again with a more specific substring to identify the one you want.${hint}`,
              },
            ],
            isError: true,
          },
        };
      }
      const target = targets[0]!;
      if (target.kind === "rich-text" && target.crossesBoundary) {
        return {
          response: {
            content: [
              {
                type: "text" as const,
                text: `Cannot replace "${args.old_text}": the match crosses a formatting boundary (e.g. a link or bold section). Use a more specific substring that stays within one formatting run.`,
              },
            ],
            isError: true,
          },
        };
      }
      let ops: Json0Op[];
      if (target.kind === "rich-text") {
        const deltaOps: Array<Record<string, unknown>> = [];
        if (target.offset > 0) deltaOps.push({ retain: target.offset });
        deltaOps.push({ delete: target.matchedLen });
        if (args.new_text) deltaOps.push(...markdownToDelta(args.new_text, { blocks: false }));
        ops = [{ p: target.fieldPath, t: "rich-text", o: deltaOps }];
      } else {
        const newValue =
          target.oldValue.slice(0, target.offset) +
          args.new_text +
          target.oldValue.slice(target.offset + target.matchedLen);
        ops = [{ p: target.fieldPath, od: target.oldValue, oi: newValue }];
      }
      await submit(ops);
      return { targetLabel: target.label, tripTitle: trip.title };
    });
    if ("response" in result && result.response) return result.response;

    const oldPreview = previewText(args.old_text);
    const newPreview = previewText(args.new_text || "(empty)");
    return {
      content: [
        {
          type: "text",
          text: `Updated ${result.targetLabel} in "${result.tripTitle}". Changed "${oldPreview}" → "${newPreview}".`,
        },
      ],
    };
  } catch (err) {
    const msg =
      err instanceof WanderlogError
        ? err.toUserMessage()
        : `Unexpected error: ${(err as Error).message}`;
    return { content: [{ type: "text", text: msg }], isError: true };
  }
}

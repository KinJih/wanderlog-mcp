import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import { formatTime } from "../formatters/time.js";
import type { Json0Op } from "../ot/apply.js";
import { resolvePlaceRef } from "../resolvers/place-ref.js";
import { deltaPlainText, markdownToDelta, NOTE_MARKDOWN_HINT } from "../rich-text.js";
import { isPlaceBlock, type QuillDelta } from "../types.js";
import { extractDeltaText } from "./remove-note.js";
import {
  appendedNotePlainText,
  assertBlockAtPath,
  buildNoteAppendDelta,
  buildNoteReplaceDelta,
  findBlockById,
  normalizeNote,
  submitOp,
  validateTimeInputs,
} from "./shared.js";

export const annotatePlaceInputSchema = {
  trip_key: z.string().min(1).describe("The trip containing the place."),
  place: z
    .string()
    .min(1)
    .describe(
      "Natural-language reference to the place. Examples: 'Sensō-ji', 'the hotel', 'Queenstown Gardens on day 2', 'Louvre in Museums'. Supports ordinals for duplicates: '2nd Starbucks', and list filters via ' in <list>'.",
    ),
  note: z
    .string()
    .optional()
    .describe(
      `Set or replace the inline note on this place. Practical context: transit, tips, timing, what to see. ${NOTE_MARKDOWN_HINT} To keep existing formatting, start from the note as wanderlog_get_trip renders it (Markdown, detailed format, minus the six spaces it indents continuation lines with) and write it back whole. To add to a note without rewriting it, use append_note instead.`,
    ),
  append_note: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Text to add to the end of the place's existing note, after a space. Start it with punctuation (e.g. \". Free.\") to attach it directly, such as to finish a note that lacks a full stop. The existing text and its formatting are left untouched; if the place has no note, this becomes the note. Inline Markdown (bold, italic, links) is supported. Cannot be combined with 'note'.",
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
    .describe("Set or replace the start time (HH:mm format)."),
  end_time: z
    .string()
    .regex(/^\d{2}:\d{2}$/, "must be HH:mm")
    .optional()
    .describe("Set or replace the end time (HH:mm format)."),
};

export const annotatePlaceDescription = `
Updates an existing place in a Wanderlog trip with an inline note, start/end time, or both.
Use this to enrich places that were already added — set practical context, scheduled times,
or both in one call. For a visit crossing midnight, set overnight: true.

At least one of note, append_note, start_time, or end_time must be provided. Use append_note to
add text to a note someone else wrote while keeping their words and formatting exactly.

The place is resolved by natural-language reference (same syntax as wanderlog_remove_place).
If ambiguous, returns a disambiguation list without making changes.
`.trim();

type Args = {
  trip_key: string;
  place: string;
  note?: string;
  append_note?: string;
  start_time?: string;
  end_time?: string;
  overnight?: boolean;
};

export async function annotatePlace(
  ctx: AppContext,
  args: Args,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  try {
    validateTimeInputs(args.start_time, args.end_time, args.overnight);
    if (!args.note && !args.append_note && !args.start_time && !args.end_time) {
      throw new WanderlogValidationError(
        "At least one of note, append_note, start_time, or end_time must be provided",
      );
    }
    if (args.note && args.append_note) {
      throw new WanderlogValidationError("Provide either note or append_note, not both.");
    }

    const result = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const resolved = resolvePlaceRef(entry.snapshot, args.place);
      if (resolved.kind === "none") {
        throw new WanderlogError(
          `No place matching "${args.place}" found in "${entry.snapshot.title}"`,
          "place_ref_not_found",
          {
            hint: "Check the place name or use wanderlog_get_trip to see what's in the itinerary.",
            followUps: [
              `Call wanderlog_get_trip with trip_key "${args.trip_key}" to see all places.`,
            ],
          },
        );
      }
      if (resolved.kind === "ambiguous") {
        const lines = resolved.candidates.map((c, i) => {
          const name = isPlaceBlock(c.block) ? c.block.place.name : `block #${c.block.id}`;
          const loc = c.section.date ? `day ${c.section.date}` : c.section.heading || "unscheduled";
          return `  ${i + 1}. ${name} (${loc})`;
        });
        return {
          response: {
            content: [
              {
                type: "text" as const,
                text: `Multiple places match "${args.place}":\n${lines.join("\n")}\n\nRetry with a more specific reference or an ordinal prefix (e.g. "1st ${args.place}").`,
              },
            ],
          },
        };
      }

      const blockId = resolved.match.block.id;
      const placeName = isPlaceBlock(resolved.match.block)
        ? resolved.match.block.place.name
        : `block #${blockId}`;

      const { sectionIndex, blockIndex } = resolved.match;
      const target = assertBlockAtPath(entry.snapshot, sectionIndex, blockIndex, blockId);
      const blockPath = ["itinerary", "sections", sectionIndex, "blocks", blockIndex];
      const ops: Json0Op[] = [];
      let expectedNote: string | undefined;
      if (args.note || args.append_note) {
        const existingText = (target as { text?: QuillDelta }).text;
        expectedNote = args.note
          ? normalizeNote(deltaPlainText(markdownToDelta(args.note)))
          : appendedNotePlainText(existingText, args.append_note!);
        ops.push({
          p: [...blockPath, "text"],
          t: "rich-text",
          o: args.note
            ? buildNoteReplaceDelta(existingText, args.note)
            : buildNoteAppendDelta(existingText, args.append_note!),
        });
      }

      if (args.start_time || args.end_time) {
        const existing = target as { startTime?: string | null; endTime?: string | null };
        validateTimeInputs(
          args.start_time ?? (existing.startTime ? formatTime(existing.startTime) : undefined),
          args.end_time ?? (existing.endTime ? formatTime(existing.endTime) : undefined),
          args.overnight,
        );
        for (const [field, value] of [
          ["startTime", args.start_time],
          ["endTime", args.end_time],
        ] as const) {
          if (value === undefined) continue;
          const op: Json0Op = { p: [...blockPath, field], oi: value };
          if (field in existing) op.od = existing[field];
          ops.push(op);
        }
      }
      await submit(ops);

      const updated = findBlockById(entry.snapshot, blockId)?.block;
      if (!updated) {
        throw new WanderlogError("Updated place could not be verified", "stale_target");
      }
      const record = updated as Record<string, unknown>;
      // Equality, not `includes`: an appended note still contains the new text.
      const noteText = normalizeNote(extractDeltaText(record.text as QuillDelta | undefined));
      if (
        (expectedNote !== undefined && noteText !== expectedNote) ||
        (args.start_time && record.startTime !== args.start_time) ||
        (args.end_time && record.endTime !== args.end_time)
      ) {
        throw new WanderlogError("Updated place fields could not be verified", "stale_target");
      }
      return { placeName, tripTitle: entry.snapshot.title };
    });
    if ("response" in result && result.response) return result.response;

    const parts = [`Updated ${result.placeName} in "${result.tripTitle}".`];
    if (args.start_time) {
      parts.push(`Time: ${args.start_time}${args.end_time ? `–${args.end_time}` : ""}.`);
    }
    const written = args.note ?? args.append_note;
    if (written) {
      const preview = written.length > 60 ? `${written.slice(0, 57)}…` : written;
      parts.push(`${args.note ? "Note" : "Appended to note"}: "${preview}"`);
    }
    return { content: [{ type: "text", text: parts.join(" ") }] };
  } catch (err) {
    const msg =
      err instanceof WanderlogError
        ? err.toUserMessage()
        : `Unexpected error: ${(err as Error).message}`;
    return { content: [{ type: "text", text: msg }], isError: true };
  }
}

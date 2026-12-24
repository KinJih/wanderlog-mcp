import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import { formatTime } from "../formatters/time.js";
import type { Json0Op } from "../ot/apply.js";
import { resolvePlaceRef } from "../resolvers/place-ref.js";
import { composeDelta, deltaPlainText, NOTE_MARKDOWN_HINT } from "../rich-text.js";
import { isPlaceBlock, type TripPlan, type QuillDelta } from "../types.js";
import { findBlocksById } from "./bookings-shared.js";
import { extractDeltaText } from "./remove-note.js";
import {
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
  duration_minutes: z
    .number()
    .int()
    .min(1)
    .max(1439)
    .optional()
    .describe(
      "Visit length in minutes. Uses start_time or the existing start. Replaces the end time. Cannot be combined with end_time.",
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
Updates a place’s inline note, start and end times, or visit duration.
Use this to enrich places that were already added — set practical context, scheduled times,
or both in one call. For a visit crossing midnight, set overnight: true.

At least one of note, append_note, start_time, end_time, or duration_minutes must be provided. Use append_note to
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
  duration_minutes?: number;
};

function validateEdit(args: Args) {
  validateTimeInputs(args.start_time, args.end_time, args.overnight);
  if (
    args.duration_minutes !== undefined &&
    (args.end_time !== undefined ||
      !annotatePlaceInputSchema.duration_minutes.safeParse(args.duration_minutes).success)
  )
    throw new WanderlogValidationError("Use duration_minutes from 1 to 1439 without end_time.");
  if (
    !args.note &&
    !args.append_note &&
    !args.start_time &&
    !args.end_time &&
    !args.duration_minutes
  ) {
    throw new WanderlogValidationError(
      "At least one of note, append_note, start_time, end_time, or duration_minutes must be provided",
    );
  }
  if (args.note && args.append_note) {
    throw new WanderlogValidationError("Provide either note or append_note, not both.");
  }
}

function planEdit(snapshot: TripPlan, args: Args, batch = false) {
  const resolved = resolvePlaceRef(snapshot, args.place, { checkOrdinalNames: true });
  if (resolved.kind === "none") {
    throw new WanderlogError(
      `No place matching "${args.place}" found in "${snapshot.title}"`,
      "place_ref_not_found",
      {
        hint: "Check the place name or use wanderlog_get_trip to see what's in the itinerary.",
        followUps: [`Call wanderlog_get_trip with trip_key "${args.trip_key}" to see all places.`],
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
  const target = assertBlockAtPath(snapshot, sectionIndex, blockIndex, blockId);
  if (
    batch &&
    (!isPlaceBlock(target) ||
      target.hotel ||
      resolved.match.section.type === "hotels" ||
      !Number.isSafeInteger(blockId) ||
      findBlocksById(snapshot, blockId).length !== 1)
  )
    throw new WanderlogValidationError("Choose a unique place visit for each edit.");
  const blockPath = ["itinerary", "sections", sectionIndex, "blocks", blockIndex];
  const ops: Json0Op[] = [];
  let expectedNote: string | undefined;
  if (args.note || args.append_note) {
    const existingText = (target as { text?: QuillDelta }).text;
    const change = args.note
      ? buildNoteReplaceDelta(existingText, args.note)
      : buildNoteAppendDelta(existingText, args.append_note!);
    expectedNote = normalizeNote(deltaPlainText(composeDelta(existingText?.ops ?? [], change)));
    ops.push({ p: [...blockPath, "text"], t: "rich-text", o: change });
  }

  let endTime = args.end_time;
  let startTime = args.start_time;
  if (args.duration_minutes !== undefined) {
    if (
      !isPlaceBlock(target) ||
      target.hotel ||
      resolved.match.section.type === "hotels" ||
      !Number.isSafeInteger(blockId) ||
      findBlocksById(snapshot, blockId).length !== 1
    )
      throw new WanderlogValidationError("Choose a unique place visit for duration_minutes.");
    startTime ??= target.startTime ? formatTime(target.startTime) : undefined;
    if (!startTime)
      throw new WanderlogValidationError("Set start_time before specifying a visit duration.");
    validateTimeInputs(startTime);
    const total =
      Number(startTime.slice(0, 2)) * 60 + Number(startTime.slice(3)) + args.duration_minutes;
    endTime =
      String(Math.floor(total / 60) % 24).padStart(2, "0") +
      ":" +
      String(total % 60).padStart(2, "0");
  }
  if (args.start_time || endTime) {
    const existing = target as { startTime?: string | null; endTime?: string | null };
    validateTimeInputs(
      args.start_time ?? (existing.startTime ? formatTime(existing.startTime) : undefined),
      endTime ?? (existing.endTime ? formatTime(existing.endTime) : undefined),
      args.overnight,
    );
    for (const [field, value] of [
      ["startTime", args.start_time],
      ["endTime", endTime],
    ] as const) {
      if (value === undefined) continue;
      const op: Json0Op = { p: [...blockPath, field], oi: value };
      if (field in existing) op.od = existing[field];
      ops.push(op);
    }
  }

  return {
    blockId,
    placeName,
    startTime,
    endTime,
    ops,
    verify(current: TripPlan) {
      const updated = findBlockById(current, blockId)?.block;
      if (
        !updated ||
        (batch &&
          (!isPlaceBlock(updated) ||
            updated.hotel ||
            findBlocksById(current, blockId).length !== 1))
      ) {
        throw new WanderlogError("Updated place could not be verified", "stale_target");
      }
      const record = updated as Record<string, unknown>;
      if (args.start_time || endTime) {
        validateTimeInputs(
          typeof record.startTime === "string" ? formatTime(record.startTime) : undefined,
          typeof record.endTime === "string" ? formatTime(record.endTime) : undefined,
          args.overnight,
        );
      }
      // Equality, not `includes`: an appended note still contains the new text.
      const noteText = normalizeNote(extractDeltaText(record.text as QuillDelta | undefined));
      if (
        (expectedNote !== undefined && noteText !== expectedNote) ||
        (args.start_time && record.startTime !== args.start_time) ||
        (endTime && record.endTime !== endTime) ||
        (args.duration_minutes !== undefined &&
          (!isPlaceBlock(updated) ||
            !updated.startTime ||
            formatTime(updated.startTime) !== startTime ||
            findBlocksById(current, blockId).length !== 1))
      ) {
        throw new WanderlogError("Updated place fields could not be verified", "stale_target");
      }
    },
  };
}

function verifySavedEdits(snapshot: TripPlan, plans: Array<{ verify(current: TripPlan): void }>) {
  try {
    for (const plan of plans) plan.verify(snapshot);
  } catch {
    throw new WanderlogError(
      "Wanderlog saved the write, but the updated place fields could not be verified.",
      "write_saved_unverified",
      "Read the trip with wanderlog_get_trip before retrying to avoid appending notes twice.",
    );
  }
}

export async function annotatePlace(
  ctx: AppContext,
  args: Args,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  try {
    validateEdit(args);
    const result = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const plan = planEdit(entry.snapshot, args);
      if (plan.response) return plan;
      await submit(plan.ops);
      verifySavedEdits(entry.snapshot, [plan]);
      return { ...plan, tripTitle: entry.snapshot.title };
    });
    if ("response" in result && result.response) return result.response;

    const parts = [`Updated ${result.placeName} in "${result.tripTitle}".`];
    if (result.startTime) {
      parts.push(`Time: ${result.startTime}${result.endTime ? `–${result.endTime}` : ""}.`);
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

const editSchema = z.strictObject(annotatePlaceInputSchema).omit({ trip_key: true });
export const batchAnnotatePlacesInputSchema = z.strictObject({
  trip_key: annotatePlaceInputSchema.trip_key,
  edits: z
    .array(editSchema)
    .min(1)
    .max(50)
    .describe("One edit per distinct existing place visit, in request order."),
  preview: z
    .boolean()
    .optional()
    .describe("Set true to validate and show changes without writing. Defaults to false."),
});

type BatchArgs = z.infer<typeof batchAnnotatePlacesInputSchema>;

export async function batchAnnotatePlaces(
  ctx: AppContext,
  input: BatchArgs,
): ReturnType<typeof annotatePlace> {
  try {
    const { trip_key, edits, preview } = batchAnnotatePlacesInputSchema.parse(input);
    return await submitOp(ctx, trip_key, async (entry, submit) => {
      const seen = new Set<number>();
      const plans = edits.map((edit, i) => {
        const args = { ...edit, trip_key };
        validateEdit(args);
        const plan = planEdit(entry.snapshot, args, true);
        if (plan.response) throw new WanderlogValidationError(plan.response.content[0]!.text);
        if (seen.has(plan.blockId))
          throw new WanderlogValidationError(
            `Edit ${i + 1} targets the same visit twice. Combine its changes in one edit.`,
          );
        seen.add(plan.blockId);
        const changes = [
          edit.start_time && `start ${edit.start_time}`,
          plan.endTime && `end ${plan.endTime}`,
          edit.note && `replace note with "${edit.note}"`,
          edit.append_note && `append "${edit.append_note}"`,
        ].filter(Boolean);
        return {
          ...plan,
          line: `${i + 1}. ${plan.placeName} (${edit.place}): ${changes.join(", ")}`,
        };
      });
      if (!preview) {
        await submit(plans.flatMap((plan) => plan.ops));
        verifySavedEdits(entry.snapshot, plans);
      }
      const header = preview
        ? "Preview only. No changes saved."
        : `Updated ${plans.length} place visits.`;
      return {
        content: [
          { type: "text" as const, text: [header, ...plans.map((plan) => plan.line)].join("\n") },
        ],
      };
    });
  } catch (err) {
    const text =
      err instanceof WanderlogError
        ? err.toUserMessage()
        : err instanceof z.ZodError
          ? "Provide 1–50 valid place edits. Use preview: true for a read-only preview. Unknown fields are rejected."
          : "Unable to verify batch changes. Check the trip before retrying.";
    return { content: [{ type: "text" as const, text }], isError: true };
  }
}

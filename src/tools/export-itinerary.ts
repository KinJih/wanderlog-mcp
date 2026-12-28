import { createHash } from "node:crypto";
import { z } from "zod";
import type { AppContext } from "../context.js";
import type { ToolResult, TripPlan } from "../types.js";
import { exportCalendar } from "./export-calendar.js";
import { exportRows, type ExportRow } from "./export-row.js";
import { isValidDate } from "./shared.js";
import { assertCredentialFree } from "./trip-backup.js";

const date = z.string().refine(isValidDate, "Use a valid YYYY-MM-DD date.");
export const exportItineraryInputSchema = z.strictObject({
  trip_key: z.string().min(1),
  format: z.enum(["markdown", "csv", "ics"]),
  start_date: date.optional(),
  end_date: date.optional(),
  timezone: z
    .string()
    .min(1)
    .max(100)
    .optional()
    .describe("IANA time zone for timed calendar entries. Omit for floating local times."),
  cursor: z
    .string()
    .regex(/^\d{1,12}\.[a-f0-9]{64}$/)
    .optional(),
  page_size: z.number().int().min(1).max(200).default(200),
});
export const exportItineraryDescription =
  "Export a trip or inclusive date range as Markdown, CSV or iCalendar. Returns JSON with text and next_cursor. Repeat the same options with cursor to get the next standalone page. Each CSV page has a header and each calendar page is importable. No travel data is changed.";

function csvCell(raw: string) {
  const safe = /^[\s\p{Cc}\u200b-\u200f\u202a-\u202e\ufeff]*[=+@＝＋＠－-]|^[\t\r\n]/u.test(raw)
    ? "'" + raw
    : raw;
  return '"' + safe.replaceAll('"', '""') + '"';
}

function markdown(raw: string) {
  return raw
    .replace(/[&<>]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[character]!)
    .replace(/[\\`*_{}[\]()#+\-.!|~]/g, "\\$&")
    .replace(/\r\n?|\n/g, " ");
}

const columns = [
  "kind",
  "title",
  "section",
  "startDate",
  "startTime",
  "endDate",
  "endTime",
  "address",
  "notes",
] as const;
function render(
  rows: ExportRow[],
  format: z.infer<typeof exportItineraryInputSchema>["format"],
  zone?: string,
) {
  if (format === "ics") return exportCalendar(rows, zone);
  if (format === "csv")
    return (
      [
        columns.join(","),
        ...rows.map((row) => columns.map((col) => csvCell(row[col] ?? "")).join(",")),
      ].join("\r\n") + "\r\n"
    );
  const lines = ["# Itinerary"];
  for (const row of rows) {
    const start = [row.startDate, row.startTime].filter(Boolean).join(" ");
    const end = [row.endDate, row.endTime].filter(Boolean).join(" ");
    lines.push(
      "",
      "## " + markdown(row.title),
      "- " + markdown([row.kind, row.section, start, end].filter(Boolean).join(" · ")),
    );
    if (row.address) lines.push("- " + markdown(row.address));
    if (row.notes) lines.push("", markdown(row.notes));
  }
  return lines.join("\n") + "\n";
}

function safeRow(ctx: AppContext, trip: TripPlan, row: ExportRow): ExportRow {
  function clean(value: string) {
    if (/wanderlog\.com(?:[/:?#]|$)|connect(?:\.|%2e)sid/i.test(value)) return "[redacted]";
    try {
      assertCredentialFree(ctx, value, trip);
      return value;
    } catch {
      return "[redacted]";
    }
  }
  return {
    ...row,
    title: clean(row.title),
    section: clean(row.section),
    address: clean(row.address),
    notes: clean(row.notes),
  };
}

type Args = z.infer<typeof exportItineraryInputSchema>;
export async function exportItinerary(ctx: AppContext, input: Args): Promise<ToolResult> {
  function error(message: string): ToolResult {
    return { isError: true, content: [{ type: "text", text: message }] };
  }
  try {
    const args = exportItineraryInputSchema.parse(input);
    const { trip_key, format, start_date, end_date, timezone, cursor, page_size } = args;
    if (start_date && end_date && start_date > end_date)
      return error("Start date must precede or equal end date.");
    if (timezone) {
      if (format !== "ics") return error("Timezone applies to calendar exports only.");
      try {
        new Intl.DateTimeFormat("en", { timeZone: timezone });
      } catch {
        return error("Use an IANA time zone such as Asia/Taipei.");
      }
    }
    const trip = await ctx.tripCache.read(trip_key);
    const rows = exportRows(trip, start_date, end_date).map((row) => safeRow(ctx, trip, row));
    if (!rows.length && format === "ics") return error("No matching calendar entries.");
    const digest = createHash("sha256")
      .update(JSON.stringify([trip.id, ctx.userId, format, timezone, start_date, end_date, rows]))
      .digest("hex");
    const [position, previousDigest] = cursor?.split(".") ?? [];
    const offset = Number(position ?? 0);
    if (cursor && (previousDigest !== digest || offset >= rows.length))
      return error("Export changed or cursor is invalid. Start again without a cursor.");
    let end = Math.min(offset + page_size, rows.length);
    let output = render(rows.slice(offset, end), format, timezone);
    while (Buffer.byteLength(output) > 256_000 && end - offset > 1) {
      end = offset + Math.ceil((end - offset) / 2);
      output = render(rows.slice(offset, end), format, timezone);
    }
    if (Buffer.byteLength(output) > 256_000)
      return error("One export record exceeds 256 KB. Review its notes before exporting.");
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            format,
            mime_type: { markdown: "text/markdown", csv: "text/csv", ics: "text/calendar" }[format],
            count: end - offset,
            text: output,
            next_cursor: end < rows.length ? end + "." + digest : null,
          }),
        },
      ],
    };
  } catch {
    return error("Could not export the itinerary. Check the trip, dates and time zone.");
  }
}

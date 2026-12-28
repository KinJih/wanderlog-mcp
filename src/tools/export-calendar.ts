import { WanderlogValidationError } from "../errors.js";
import type { ExportRow } from "./export-row.js";

const DAY_MS = 86_400_000;

function escapeText(value: string): string {
  return value
    .replace(/\p{Cc}/gu, (character) => ("\t\r\n".includes(character) ? character : ""))
    .replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/[,;]/g, "\\$&");
}

function foldLine(line: string): string {
  if (Buffer.byteLength(line) <= 75) return line;
  const parts: string[] = [];
  let bytes = 0;
  let start = 0;
  let index = 0;
  for (const char of line) {
    const size = Buffer.byteLength(char);
    if (bytes + size > 75) {
      parts.push(line.slice(start, index));
      start = index;
      bytes = 1; // Continuation lines start with one space.
    }
    bytes += size;
    index += char.length;
  }
  parts.push(line.slice(start));
  return parts.join("\r\n ");
}

function utcStamp(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, "") + "Z";
}

function nextDate(date: string): string {
  const tomorrow = new Date(Date.parse(date) + DAY_MS).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tomorrow))
    throw new WanderlogValidationError("The all-day event ends beyond the calendar date range.");
  return tomorrow;
}

function resolveTimeZone(timezone?: string) {
  if (timezone === undefined) return;
  let formatter: Intl.DateTimeFormat;
  try {
    if (/^[+-]/.test(timezone)) throw new RangeError("Expected a named zone");
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      timeZoneName: "longOffset",
    });
  } catch {
    throw new WanderlogValidationError("Enter an IANA time zone, for example Asia/Taipei.");
  }

  const offsetsByDate = new Map<string, number[]>();
  function offsetAt(instant: number): number {
    const label = formatter
      .formatToParts(instant)
      .find((part) => part.type === "timeZoneName")?.value;
    if (label === "GMT") return 0;
    const parts = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(label ?? "");
    if (!parts) throw new WanderlogValidationError("Could not resolve the calendar time zone.");
    const [, sign, hours, minutes, seconds = "0"] = parts;
    return (sign === "-" ? -1 : 1) * (+hours! * 3600 + +minutes! * 60 + +seconds) * 1000;
  }

  return (date: string, time: string): string => {
    const wallClock = Date.parse(`${date}T${time}:00Z`);
    let offsets = offsetsByDate.get(date);
    if (!offsets) {
      const midnight = Date.parse(date);
      offsets = [
        ...new Set(
          [-36, -12, 0, 12, 24, 36, 60].map((hours) => offsetAt(midnight + hours * 3_600_000)),
        ),
      ];
      offsetsByDate.set(date, offsets);
    }
    const instant = offsets
      .map((offset) => wallClock - offset)
      .filter((candidate) => candidate + offsetAt(candidate) === wallClock)
      .sort((a, b) => a - b)[0];
    // RFC 5545 chooses the first occurrence of a repeated time and the offset
    // preceding a forward jump for a time inside the gap.
    return utcStamp(instant ?? wallClock - offsets[0]!);
  };
}

export function exportCalendar(rows: readonly ExportRow[], timezone?: string): string {
  if (!rows.length) throw new WanderlogValidationError("No matching calendar entries.");
  const inZone = resolveTimeZone(timezone);
  const stamp = utcStamp(Date.now());
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Wanderdog//Itinerary Export//EN",
    "CALSCALE:GREGORIAN",
  ];
  const dateValue = (date: string) => date.replaceAll("-", "");
  function dateTime(date: string, time: string): string {
    return inZone?.(date, time) ?? `${dateValue(date)}T${time.replace(":", "")}00`;
  }

  for (const row of rows) {
    const component = row.startDate ? "VEVENT" : "VTODO";
    lines.push(
      `BEGIN:${component}`,
      `UID:${escapeText(row.uid)}@wanderlog-mcp.invalid`,
      `DTSTAMP:${stamp}`,
    );
    lines.push(`SUMMARY:${escapeText(row.title)}`);
    if (row.address) lines.push(`LOCATION:${escapeText(row.address)}`);
    const description = [row.section, row.notes].filter(Boolean);
    const endDate = row.endDate ?? row.startDate;
    if (!row.startDate && endDate) {
      if (row.endTime) lines.push(`DUE:${dateTime(endDate, row.endTime)}`);
      else lines.push(`DUE;VALUE=DATE:${dateValue(endDate)}`);
    } else if (row.startDate && row.startTime) {
      const start = dateTime(row.startDate, row.startTime);
      lines.push(`DTSTART:${start}`);
      if (endDate && row.endTime) {
        const end = dateTime(endDate, row.endTime);
        if (end > start) lines.push(`DTEND:${end}`);
        else description.push(`End (local): ${endDate} ${row.endTime}`);
      } else if (row.endDate) {
        description.push(`End date: ${row.endDate}`);
      }
    } else if (row.startDate) {
      lines.push(`DTSTART;VALUE=DATE:${dateValue(row.startDate)}`);
      if (endDate) {
        const exclusiveEnd =
          row.endDate && (row.kind === "hotel" || row.endTime === "00:00")
            ? endDate
            : nextDate(endDate);
        if (exclusiveEnd > row.startDate) lines.push(`DTEND;VALUE=DATE:${dateValue(exclusiveEnd)}`);
      }
      if (row.endTime) description.push(`End (local): ${endDate} ${row.endTime}`);
    }
    if (description.length) lines.push(`DESCRIPTION:${escapeText(description.join("\n"))}`);
    lines.push(`END:${component}`);
  }
  lines.push("END:VCALENDAR");
  return lines.map(foldLine).join("\r\n") + "\r\n";
}

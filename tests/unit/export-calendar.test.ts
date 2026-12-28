import { expect, it } from "vitest";
import { exportCalendar } from "../../src/tools/export-calendar.ts";
import type { ExportRow } from "../../src/tools/export-row.ts";

const row: ExportRow = {
  uid: "1c8325319bb78b502754de9222f4465d0491e832",
  kind: "place",
  section: "臺北",
  title: "象山",
  address: "信義區",
  notes: "自由參觀",
};

function event(fields: Partial<ExportRow>, timezone?: string) {
  return exportCalendar([{ ...row, ...fields }], timezone);
}

it("writes a complete calendar and preserves unscheduled entries as tasks", () => {
  const calendar = event({});
  expect(calendar).toMatch(/^BEGIN:VCALENDAR\r\nVERSION:2.0\r\n/);
  expect(calendar).toMatch(/END:VTODO\r\nEND:VCALENDAR\r\n$/);
  expect(calendar).toContain(`UID:${row.uid}@wanderlog-mcp.invalid\r\n`);
  expect(calendar).toMatch(/DTSTAMP:\d{8}T\d{6}Z\r\n/);
  expect(calendar).not.toContain("DTSTART");
  expect(event({ endDate: "2095-01-05", endTime: "12:00" })).toContain("DUE:20950105T120000");
  expect(event({ endDate: "2095-01-05" })).toContain("DUE;VALUE=DATE:20950105");
});

it("folds UTF-8 properties at 75 octets without splitting characters", () => {
  const title = "繁體中文𠮷".repeat(70);
  const calendar = event({ title });
  expect(calendar.split("\r\n").every((line) => Buffer.byteLength(line) <= 75)).toBe(true);
  expect(Buffer.from(calendar).toString("utf8")).toBe(calendar);
  expect(calendar.replace(/\r\n /g, "")).toContain("SUMMARY:" + title + "\r\n");
});

it("escapes text characters and prevents calendar property injection", () => {
  const calendar = event({ title: "a,b;c\\d\r\nEND:VEVENT\u0000", notes: "行一\r行二\n行三" });
  expect(calendar).toContain("SUMMARY:a\\,b\\;c\\\\d\\nEND:VEVENT\r\n");
  expect(calendar).toContain("DESCRIPTION:臺北\\n行一\\n行二\\n行三\r\n");
  expect(calendar).not.toContain("\r\nEND:VEVENT\r\n");
});

it("writes all-day ranges with exclusive ends and leaves calendar dates unzoned", () => {
  const calendar = event({ startDate: "2028-02-29", endDate: "2028-02-29" }, "Asia/Taipei");
  expect(calendar).toContain("DTSTART;VALUE=DATE:20280229\r\nDTEND;VALUE=DATE:20280301\r\n");
  const hotel = event({ kind: "hotel", startDate: "2095-12-31", endDate: "2096-01-02" });
  expect(hotel).toContain("DTSTART;VALUE=DATE:20951231\r\nDTEND;VALUE=DATE:20960102\r\n");
});

it("keeps overnight clock values floating when a time zone is not supplied", () => {
  const calendar = event({
    startDate: "2095-12-31",
    endDate: "2096-01-01",
    startTime: "23:30",
    endTime: "00:15",
  });
  expect(calendar).toContain("DTSTART:20951231T233000\r\nDTEND:20960101T001500\r\n");
});

it("converts a named time zone to UTC across date and DST boundaries", () => {
  const calendar = event({ startDate: "2026-01-01", startTime: "01:05" }, "Asia/Taipei");
  expect(calendar).toContain("DTSTART:20251231T170500Z\r\n");
  const dst = event(
    { startDate: "2026-03-08", startTime: "01:30", endTime: "03:30" },
    "America/New_York",
  );
  expect(dst).toContain("DTSTART:20260308T063000Z\r\nDTEND:20260308T073000Z\r\n");
});

it("uses the first occurrence in a fold and the previous offset in a gap", () => {
  const fold = event({ startDate: "2026-11-01", startTime: "01:30" }, "America/New_York");
  expect(fold).toContain("DTSTART:20261101T053000Z\r\n");
  const gap = event({ startDate: "2026-03-08", startTime: "02:30" }, "America/New_York");
  expect(gap).toContain("DTSTART:20260308T073000Z\r\n");
});

it("preserves a locally reversed transport endpoint without emitting invalid DTEND", () => {
  const calendar = event({
    kind: "flight",
    startDate: "2026-03-08",
    startTime: "18:00",
    endDate: "2026-03-07",
    endTime: "12:00",
  });
  expect(calendar).not.toContain("DTEND");
  expect(calendar).toContain("End (local): 2026-03-07 12:00");
});

it.each(["", "Bogus/Zone", "+0800", "Etc/UTC\r\nX-Injected:1"])(
  "rejects invalid named time zone %j",
  (timezone) => {
    expect(() => event({}, timezone)).toThrow("IANA time zone");
  },
);

it("rejects an empty calendar and keeps partial cross-day times", () => {
  expect(() => exportCalendar([])).toThrow("No matching calendar");
  expect(
    event({
      kind: "train",
      startDate: "2095-12-31",
      startTime: "23:00",
      endDate: "2096-01-01",
      endTime: undefined,
    }),
  ).toContain("End date: 2096-01-01");
  expect(
    event({
      kind: "train",
      startDate: "2095-12-31",
      startTime: undefined,
      endDate: "2096-01-01",
      endTime: "00:00",
    }),
  ).toContain("DTEND;VALUE=DATE:20960101");
});

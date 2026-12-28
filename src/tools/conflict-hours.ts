const DAY = 1440;
type Range = [number, number];
const weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function clock(text: string, closing: boolean) {
  const match = /^(上午|下午)?(\d{1,2})(?::([0-5]\d))?\s*(am|pm)?$/.exec(text.trim());
  if (!match || (match[1] && match[4])) return;
  let h = Number(match[2]);
  const m = Number(match[3] ?? 0);
  const period = match[1] ?? match[4];
  if (period) {
    if (h < 1 || h > 12) return;
    h = (h % 12) + (period === "pm" || period === "下午" ? 12 : 0);
  } else if (!match[3] || (h >= 24 && !(closing && h === 24 && m === 0))) return;
  return h * 60 + m;
}

function ranges(value: string): Range[] | undefined {
  if (/^(closed|休息|公休|休館|休業)$/.test(value)) return [];
  if (/^(open 24 hours|24\s*小時營業|全天營業)$/.test(value)) return [[0, DAY]];
  const result: Range[] = [];
  for (const pair of value.split(/[,，、]/)) {
    const parts = pair.split(/[-–—~至]/);
    if (parts.length !== 2) return;
    // Do not infer an omitted AM/PM marker from the opposite endpoint.
    if (/am|pm|上午|下午/.test(parts[0]!) !== /am|pm|上午|下午/.test(parts[1]!)) return;
    const from = clock(parts[0]!, false);
    const to = clock(parts[1]!, true);
    if (from === undefined || to === undefined || from === to) return;
    result.push([from, to < from ? to + DAY : to]);
  }
  return result;
}
function format(value: number) {
  return (
    [Math.floor((value % DAY) / 60), value % 60].map((n) => String(n).padStart(2, "0")).join(":") +
    (value >= DAY ? " next day" : "")
  );
}

// Weekly hours are advisory. Parse only explicitly labelled weekdays; a
// localized or incomplete text must never imply a day is closed.
export function weeklyOpeningWindows(lines: unknown, date: string) {
  if (!Array.isArray(lines) || lines.length > 7) return;
  const schedule = new Map<number, Range[] | undefined>();
  for (const line of lines) {
    if (typeof line !== "string" || line.length > 500) continue;
    const match = /^([^:：]+)[:：](.*)$/.exec(line.toLowerCase().trim());
    if (!match) continue;
    const day = match[1]!.trim();
    const index = /^(?:星期|週|周)[日一二三四五六天]$/.test(day)
      ? "日一二三四五六天".indexOf(day.at(-1)!) % 7
      : weekdays.indexOf(day);
    if (index >= 0) schedule.set(index, schedule.has(index) ? undefined : ranges(match[2]!.trim()));
  }
  const today = new Date(date + "T00:00Z").getUTCDay();
  const current = schedule.get(today);
  if (!current) return;
  const windows: Range[] = [];
  for (const offset of [-1, 0, 1]) {
    for (const [a, b] of schedule.get((today + offset + 7) % 7) ?? [])
      windows.push([a + offset * DAY, b + offset * DAY]);
  }
  return { current, windows, nextDayKnown: schedule.get((today + 1) % 7) !== undefined };
}

export function hoursConflict(lines: unknown, date: string, start: number, end: number) {
  const hours = weeklyOpeningWindows(lines, date);
  if (!hours) return;
  const { current, windows, nextDayKnown } = hours;
  let until = start;
  for (const [a, b] of windows.sort(([a], [b]) => a - b)) {
    if (a > until) break;
    until = Math.max(until, b);
  }
  if (until > start) {
    if (end <= until || (until === DAY && !nextDayKnown)) return;
    return {
      kind: "visit_overrun",
      suggestion:
        "Shorten the visit to end by " + format(until) + " or move it to a longer opening.",
    };
  }
  const next = windows.find(([a]) => a > start && a < DAY);
  return {
    kind: current.length ? "outside_hours" : "closed_day",
    suggestion: next
      ? "Try arriving at " + format(next[0]) + " and confirm the closing time."
      : "Choose another open day or verify special hours.",
  };
}

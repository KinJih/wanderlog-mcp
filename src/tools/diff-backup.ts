import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogValidationError } from "../errors.js";
import type { Section } from "../types.js";
import { loadBackup, restoreTripInputSchema } from "./trip-backup.js";

export const diffBackupInputSchema = {
  trip_key: restoreTripInputSchema.trip_key,
  backup_id: restoreTripInputSchema.backup_id,
  compare_backup_id: z
    .uuid()
    .optional()
    .describe("Optional second backup of this trip. Omit to compare with the current itinerary."),
};
export const diffBackupDescription =
  "Compare a local itinerary backup to the current trip or a second backup, in that order. Read-only. Shows additions, removals, moves, relative order changes and changed fields. Section labels are local to this report. Private values are omitted.";

type ComparableSection = Omit<Section, "date"> & { date?: string | null };
type Row = {
  parent?: number;
  parentDate?: string | null;
  position: number;
  data: Record<string, unknown>;
};

function index(sections: ComparableSection[]) {
  const lists = new Map<number, Row>();
  const blocks = new Map<number, Row>();
  function add(map: Map<number, Row>, id: number, row: Row) {
    if (!Number.isSafeInteger(id) || map.has(id))
      throw new WanderlogValidationError("Cannot compare missing or duplicate itinerary IDs.");
    map.set(id, row);
  }
  sections.forEach(({ id, blocks: items, ...data }, i) => {
    add(lists, id, { position: i + 1, data });
    items.forEach(({ id: blockId, ...block }, j) =>
      add(blocks, blockId, { parent: id, parentDate: data.date, position: j + 1, data: block }),
    );
  });
  return { lists, blocks };
}

// Ignore shifts due solely to additions, removals or transfers.
function ranks(rows: Map<number, Row>, other: Map<number, Row>) {
  const counts = new Map<number | undefined, number>();
  const rank = new Map<number, number>();
  for (const [id, { parent }] of rows) {
    if (!other.has(id) || other.get(id)?.parent !== parent) continue;
    const next = (counts.get(parent) ?? 0) + 1;
    counts.set(parent, next);
    rank.set(id, next);
  }
  return rank;
}

const visibleFields = new Set([
  "type",
  "mode",
  "heading",
  "date",
  "text",
  "placeMarkerColor",
  "placeMarkerIcon",
  "place",
  "travelMode",
  "hotel",
  "startTime",
  "endTime",
  "imageKeys",
  "attachments",
  "items",
  "title",
  "flightInfo",
  "depart",
  "arrive",
  "confirmationNumber",
  "travelerNames",
  "carrier",
  "pickUp",
  "dropOff",
  "startDate",
  "endDate",
]);
function fields(a: Record<string, unknown>, b: Record<string, unknown>) {
  const changed = new Set<string>();
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (!isDeepStrictEqual(a[key], b[key])) changed.add(visibleFields.has(key) ? key : "other");
  }
  return [...changed].sort();
}

function describe(row: Row) {
  const { type, startTime, endTime } = row.data;
  const date = row.parentDate ?? row.data.date;
  const time = (value: unknown) =>
    typeof value === "string" && /^\d\d:\d\d$/.test(value) ? value : undefined;
  return {
    type:
      typeof type === "string" &&
      [
        "normal",
        "textOnly",
        "hotels",
        "flights",
        "transit",
        "rentalCars",
        "place",
        "flight",
        "train",
        "bus",
        "ferry",
        "rentalCar",
        "note",
        "checklist",
      ].includes(type)
        ? type
        : "other",
    date: typeof date === "string" && /^\d{4}-\d\d-\d\d$/.test(date) ? date : undefined,
    startTime: time(startTime),
    endTime: time(endTime),
  };
}

function compare(before: ComparableSection[], after: ComparableSection[]) {
  const a = index(before),
    b = index(after);
  const labels = new Map<number, string>();
  for (const id of new Set([...a.lists.keys(), ...b.lists.keys()]))
    labels.set(id, "List " + (labels.size + 1));
  function changes(oldRows: Map<number, Row>, newRows: Map<number, Row>) {
    const oldRanks = ranks(oldRows, newRows),
      newRanks = ranks(newRows, oldRows);
    const result = [];
    for (const id of new Set([...oldRows.keys(), ...newRows.keys()])) {
      const old = oldRows.get(id),
        next = newRows.get(id);
      const location = (row: Row) => ({
        section: labels.get(row.parent ?? id),
        ...(row.parent !== undefined ? { position: row.position } : { order: row.position }),
        ...describe(row),
      });
      if (!old && next) result.push({ change: "added", after: location(next) });
      else if (old && !next) result.push({ change: "removed", before: location(old) });
      else if (old && next) {
        const changed_fields = fields(old.data, next.data);
        const change =
          old.parent !== next.parent
            ? "moved"
            : oldRanks.get(id) !== newRanks.get(id)
              ? "reordered"
              : "modified";
        if (change !== "modified" || changed_fields.length)
          result.push({ change, changed_fields, before: location(old), after: location(next) });
      }
    }
    return result;
  }
  return { sections: changes(a.lists, b.lists), blocks: changes(a.blocks, b.blocks) };
}

export async function diffBackup(
  ctx: AppContext,
  args: z.infer<z.ZodObject<typeof diffBackupInputSchema>>,
) {
  try {
    const before = await loadBackup(ctx, args.backup_id);
    const second =
      args.compare_backup_id === undefined
        ? undefined
        : await loadBackup(ctx, args.compare_backup_id);
    const trip = await ctx.tripCache.read(args.trip_key);
    if (before.tripId !== trip.id || (second && second.tripId !== trip.id))
      throw new WanderlogValidationError("Both backups must belong to this trip.");
    const dates = ({ startDate, endDate }: { startDate: string; endDate: string }) => ({
      startDate,
      endDate,
    });
    const summary = {
      compared_to: second ? "backup" : "current",
      trip_fields: fields(dates(before), dates(second ?? trip)),
      ...compare(before.sections, second?.sections ?? trip.itinerary.sections),
    };
    return {
      content: [{ type: "text" as const, text: JSON.stringify(summary) }],
      isError: undefined,
    };
  } catch (error) {
    return {
      content: [
        {
          type: "text" as const,
          text:
            error instanceof WanderlogValidationError
              ? error.toUserMessage()
              : "Could not compare the trip backup.",
        },
      ],
      isError: true,
    };
  }
}

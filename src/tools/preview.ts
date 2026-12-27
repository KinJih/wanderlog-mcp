import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { orderedKeys } from "../ordered-keys.js";
import type { AppContext } from "../context.js";
import { WanderlogValidationError } from "../errors.js";
import { applyOp, type Json0Op } from "../ot/apply.js";
import {
  isPlaceBlock,
  isTransitBlock,
  type Block,
  type FlightBlock,
  type Section,
  type ToolResult,
  type TripPlan,
} from "../types.js";

// Only digests and expiry times survive a request. Restarting drops all approvals.
type Approval = { expires: number; digest: string };
const approvals = new Map<string, Approval>();
type Request = {
  preview: boolean;
  token?: string;
  intent: string;
  generated: Set<number>;
  digest?: string;
  changes?: string[];
};
const requests = new AsyncLocalStorage<Request>();

export function trackGeneratedId(id: number): number {
  requests.getStore()?.generated.add(id);
  return id;
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value, orderedKeys)).digest("hex");
}

function stale(): never {
  throw new WanderlogValidationError(
    "Preview expired or the plan changed. Preview again before saving.",
  );
}

// Wrap only handlers whose sole write is one atomic batch via submitOp.
// The handler still resolves names, validates inputs and checks the saved state.
export async function runWithPreview(
  ctx: AppContext,
  tool: string,
  args: Record<string, unknown>,
  handler: () => Promise<ToolResult>,
): Promise<ToolResult> {
  const { preview, preview_token: token, ...input } = args;
  if (preview === undefined && token === undefined) return handler();
  if (
    (token !== undefined || preview !== true) &&
    (preview !== false || typeof token !== "string" || !approvals.has(token))
  ) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: "Use preview: false with a current preview_token. Preview again if expired.",
        },
      ],
    };
  }
  const request: Request = {
    preview: preview === true,
    token,
    generated: new Set(),
    intent: hash([ctx.userId, tool, input]),
  };
  const result = await requests.run(request, handler);
  if (result.isError && !request.preview && request.digest) return result;
  if (result.isError)
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: request.preview
            ? "Cannot preview. Check inputs and use unambiguous references."
            : "Could not apply approval. Check the trip before previewing again.",
        },
      ],
    };
  if (!request.preview) {
    if (!request.digest)
      return {
        isError: true,
        content: [{ type: "text", text: "Approved change no longer applies. Preview again." }],
      };
    return result;
  }

  const lines = ["Preview (no changes saved)"];
  if (request.digest) {
    const now = Date.now();
    for (const [key, value] of approvals) if (value.expires <= now) approvals.delete(key);
    if (approvals.size >= 256) approvals.delete(approvals.keys().next().value!);
    const key = randomBytes(32).toString("hex");
    approvals.set(key, { expires: now + 600_000, digest: request.digest });
    lines.push(
      ...(request.changes ?? []),
      "To apply within 10 minutes, repeat the inputs with preview: false and",
      "preview_token: " + key,
    );
  } else {
    lines.push("No changes planned.");
  }
  return { content: [{ type: "text", text: lines.join("\n") }] };
}

// Called under the trip mutex, immediately before the transport submit. Verify
// the resolved plan too, since e.g. autocomplete can change between requests.
export function previewTransaction(tripKey: string, before: TripPlan, version: number) {
  const request = requests.getStore();
  if (!request) return;
  return {
    preview: request.preview,
    plan(ops: Json0Op[]): TripPlan | undefined {
      if (request.digest) stale();
      // New local IDs are random on each build. Existing identities and paths
      // are part of the approval, including for moves and deletions.
      const plan = JSON.stringify(ops, (field, value: unknown) => {
        if (field === "id" && typeof value === "number" && request.generated.has(value))
          return "<new>";
        if (field === "paidAt" && ops.some((op) => "li" in op || "oi" in op))
          return "<payment time>";
        return orderedKeys(field, value);
      });
      request.digest = hash([request.intent, tripKey, version, before, plan]);
      if (!request.preview) {
        const approval = approvals.get(request.token!);
        if (!approval || approval.expires <= Date.now() || approval.digest !== request.digest)
          stale();
        approvals.delete(request.token!);
        return;
      }
      const after = applyOp(before, ops);
      request.changes = describeChanges(before, after);
      return after;
    },
  };
}

function label(value: string): string {
  return value
    .replace(/https?:\/\/\S+/gi, "[link]")
    .replace(/\s+/g, " ")
    .slice(0, 100);
}
function sectionTitle(section: Section) {
  return label([section.date, section.heading].filter(Boolean).join(" ") || "(untitled list)");
}
function blockTitle(block: Block) {
  if (isPlaceBlock(block)) {
    return label(
      [
        block.place.name,
        block.startTime,
        block.endTime,
        block.travelMode,
        block.hotel?.checkIn,
        block.hotel?.checkOut,
      ]
        .filter(Boolean)
        .join(" "),
    );
  }
  if (block.type === "flight") {
    const flight = block as FlightBlock;
    const code = (flight.flightInfo?.airline?.iata ?? "") + (flight.flightInfo?.number ?? "");
    return label(
      [
        "flight",
        code,
        flight.depart?.date,
        flight.depart?.time,
        flight.arrive?.date,
        flight.arrive?.time,
      ]
        .filter(Boolean)
        .join(" "),
    );
  }
  if (isTransitBlock(block))
    return label(
      [block.type, block.depart?.date, block.depart?.time, block.arrive?.date, block.arrive?.time]
        .filter(Boolean)
        .join(" "),
    );
  return label(block.type);
}

// Whitelist display fields. Never stringify arbitrary itinerary objects (notes,
// attachment URLs, booking confirmations, traveler names, internal keys).
function describeChanges(before: TripPlan, after: TripPlan) {
  const lines: string[] = [];
  for (const field of ["title", "startDate", "endDate"] as const) {
    if (before[field] !== after[field])
      lines.push(field + " — " + label(before[field]) + " → " + label(after[field]));
  }
  const sections = (trip: TripPlan) =>
    new Map(trip.itinerary.sections.map((s, i) => [s.id, { s, i }]));
  const old = sections(before);
  const next = sections(after);
  for (const id of new Set([...[...next.keys()].filter((id) => !old.has(id)), ...old.keys()])) {
    const a = old.get(id),
      b = next.get(id);
    const from = a?.s,
      to = b?.s;
    if (
      !from ||
      !to ||
      a?.i !== b?.i ||
      !isDeepStrictEqual({ ...from, blocks: null }, { ...to, blocks: null })
    ) {
      const style =
        from?.placeMarkerColor !== to?.placeMarkerColor ||
        from?.placeMarkerIcon !== to?.placeMarkerIcon;
      const describe = (item: typeof a) =>
        item
          ? `#${item.i + 1} ${sectionTitle(item.s)} (${item.s.blocks.length} items)${style ? " " + label([item.s.placeMarkerColor, item.s.placeMarkerIcon].filter(Boolean).join(" ")) : ""}`
          : "absent";
      lines.push(`Section — ${describe(a)} → ${describe(b)}`);
    }
    if (!from && !to) continue;
    const positions = (s?: Section) =>
      new Map((s?.blocks ?? []).map((block, i) => [block.id, { block, i }]));
    const prior = positions(from),
      planned = positions(to);
    for (const key of new Set([...prior.keys(), ...planned.keys()])) {
      const x = prior.get(key),
        y = planned.get(key);
      if (x?.i === y?.i && isDeepStrictEqual(x?.block, y?.block)) continue;
      const describe = (item: typeof x) =>
        item ? `#${item.i + 1} ${blockTitle(item.block)}` : "absent";
      const changedFields = [
        "text",
        "hotel",
        "travelMode",
        "imageKeys",
        "attachments",
        "flightInfo",
        "items",
        "carrier",
        "confirmationNumber",
        "travelerNames",
        "depart",
        "arrive",
        "pickUp",
        "dropOff",
      ].filter(
        (field) =>
          x && y && !isDeepStrictEqual(Reflect.get(x.block, field), Reflect.get(y.block, field)),
      );
      const changed = changedFields.length ? " (" + changedFields.join(", ") + " changed)" : "";
      lines.push(`${sectionTitle(to ?? from!)} — ${describe(x)} → ${describe(y)}${changed}`);
    }
  }
  const details = (trip: TripPlan, key: "budget" | "journal" | "options") => {
    if (!trip.itinerary[key]) return "absent";
    if (key === "budget") {
      const budget = trip.itinerary.budget!;
      return [
        budget.amount && label(budget.amount.amount + " " + budget.amount.currencyCode),
        (budget.expenses?.length ?? 0) + " expenses",
        (budget.payments?.length ?? 0) + " payments",
        budget.simplifyDebt !== undefined && "simplify debt " + budget.simplifyDebt,
      ]
        .filter(Boolean)
        .join(", ");
    }
    if (key === "journal") return (trip.itinerary.journal?.stops?.length ?? 0) + " stops";
    return "configured";
  };
  for (const key of ["budget", "journal", "options"] as const) {
    if (!isDeepStrictEqual(before.itinerary[key], after.itinerary[key]))
      lines.push(
        key + " — " + details(before, key) + " → " + details(after, key) + " (details changed)",
      );
  }
  if (lines.length > 80) lines.splice(80, lines.length, `… ${lines.length - 80} more changes`);
  return lines.length ? lines : ["Trip details will change."];
}

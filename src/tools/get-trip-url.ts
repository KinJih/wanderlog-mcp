import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError } from "../errors.js";
import type { TripPlan } from "../types.js";

export const getTripUrlInputSchema = {
  trip_key: z.string().min(1).describe("The trip key from wanderlog_list_trips."),
  mode: z
    .enum(["edit", "view", "suggest"])
    .default("edit")
    .describe(
      "Which link variant to return. 'edit' (default) is the primary link with full permissions. 'view' is a read-only share link. 'suggest' is a suggest-mode share link where collaborators can propose changes.",
    ),
};

export const getTripUrlDescription = `
Returns the wanderlog.com URL for a trip so the user can open it in a browser.

Three link variants are available via the mode parameter:
  - edit    (default) — full-permission link for the owner
  - view    — read-only link for anyone who has it
  - suggest — suggest-mode link where collaborators can propose changes

Use edit only to open your own plan. For sharing with viewers, use wanderlog_get_view_link.
`.trim();

type Args = {
  trip_key: string;
  mode?: "edit" | "view" | "suggest";
};

export function pickKey(trip: TripPlan, mode: "edit" | "view" | "suggest"): string {
  if (mode === "edit") return trip.editKey ?? trip.key;
  const key = mode === "view" ? trip.viewKey : trip.suggestKey;
  if (
    typeof key !== "string" ||
    !/^[a-zA-Z0-9_-]+$/.test(key) ||
    key === trip.editKey ||
    key === trip.key ||
    trip.viewKey === trip.suggestKey
  )
    throw new WanderlogError(
      `No distinct ${mode} link is available. No edit link was returned.`,
      "missing_share_key",
    );
  return key;
}

export function buildTripUrl(
  trip: TripPlan,
  mode: "edit" | "view" | "suggest",
  baseUrl = "https://wanderlog.com",
): string {
  return `${baseUrl}/plan/${pickKey(trip, mode)}`;
}

export async function getTripUrl(
  ctx: AppContext,
  args: Args,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  try {
    const trip = await ctx.tripCache.get(args.trip_key);
    const mode = args.mode ?? "edit";
    const url = buildTripUrl(trip, mode, ctx.config.baseUrl);

    const suffix =
      mode === "view"
        ? "\n(Anyone with this link can view the trip.)"
        : mode === "suggest"
          ? "\n(Suggest-mode link — collaborators can propose changes.)"
          : "";
    return { content: [{ type: "text", text: `${url}${suffix}` }] };
  } catch (err) {
    const msg =
      err instanceof WanderlogError
        ? err.toUserMessage()
        : `Unexpected error: ${(err as Error).message}`;
    return { content: [{ type: "text", text: msg }], isError: true };
  }
}

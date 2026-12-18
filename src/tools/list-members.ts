import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError } from "../errors.js";
import { inline, members, budgetText } from "./expenses-shared.js";

export const listMembersInputSchema = { trip_key: z.string().min(1) };
export const listMembersDescription =
  "List registered contributors and editors known to the trip. Use their usernames for paid_by and split_with. Does not include anonymous viewers.";

export async function listMembers(ctx: AppContext, args: { trip_key: string }) {
  try {
    const trip = await ctx.tripCache.read(args.trip_key);
    const people = new Map(members(trip).map((m) => [m.id, m]));
    const lines = [...people.values()].map((m) => {
      const name = inline(m.name ?? "");
      const username = inline(m.username, 200);
      return name && name !== username ? `- ${name} (${username})` : `- ${username}`;
    });
    const text = budgetText([`Registered trip members (${lines.length})`, ...lines].join("\n"));
    return { content: [{ type: "text" as const, text }] };
  } catch (err) {
    const text =
      err instanceof WanderlogError ? err.toUserMessage() : "Could not list trip members.";
    return { content: [{ type: "text" as const, text }], isError: true };
  }
}

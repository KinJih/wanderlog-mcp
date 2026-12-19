// Copy workflow inspired by ajivatthamaka/wanderlog-mcp commit 5a43e2e (MIT).
import { z } from "zod";
import type { ToolResult } from "../types.js";
import type { AppContext } from "../context.js";
import { WanderlogError } from "../errors.js";
import { renameTrip } from "./rename-trip.js";
import { requireUserId } from "./shared.js";

export const copyTripInputSchema = {
  trip_key: z.string().min(1),
  title: z
    .string()
    .trim()
    .min(1)
    .refine((value) => [...value].length <= 200 && !/\p{Surrogate}/u.test(value))
    .optional()
    .describe("Optional title for the new trip, up to 200 characters."),
};
export const copyTripDescription =
  "Create a separate trip using Wanderlog's native copy action. It can include booking details and budget data. Returns the new key and visibility. Check the trip list before retrying an interrupted copy.";

export async function copyTrip(
  ctx: AppContext,
  input: z.infer<z.ZodObject<typeof copyTripInputSchema>>,
): Promise<ToolResult> {
  const args = z.object(copyTripInputSchema).safeParse(input);
  const fail = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });
  if (!args.success)
    return fail("Supply a trip key and, optionally, a nonblank title of up to 200 characters.");
  const { trip_key, title } = args.data;
  let copyRequested = false;
  let key: string | undefined;
  try {
    const userId = requireUserId(ctx);
    const source = await ctx.rest.getTrip(trip_key);
    copyRequested = true;
    const copy = await ctx.rest.copyTrip(trip_key);
    if (copy.id === source.id || copy.key === source.key)
      return fail("Could not identify a new trip. Inspect your trips before retrying.");
    key = copy.key;
    const saved = await ctx.rest.getTrip(key);
    if (saved.id !== copy.id || saved.userId !== userId || saved.key !== key)
      return fail(
        "Could not verify ownership of the new trip. Check your trip list before retrying.",
      );
    let name = saved.title;
    const summary = () =>
      `Copied "${source.title}" to "${name}". Visibility: ${saved.privacy}. Key: ${key}`;
    if (title && title !== name) {
      const result = await renameTrip(ctx, { trip_key: key, title });
      if (result.isError)
        return fail(
          summary() +
            " The new title could not be verified. Check the copy and use wanderlog_rename_trip instead of copying again.",
        );
      name = title;
    }
    return { content: [{ type: "text" as const, text: summary() }] };
  } catch (err) {
    if (!copyRequested && err instanceof WanderlogError) return fail(err.toUserMessage());
    return fail(
      `Could not verify the copy${err instanceof WanderlogError ? " (" + err.code + ")" : ""}.${key ? " Key: " + key : ""} Check your trip list before retrying to avoid duplicates.`,
    );
  }
}

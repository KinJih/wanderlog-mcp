// Adapted from lgf2111/wanderlog-mcp commit f8f23d3 (MIT).
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import { submitOp } from "./shared.js";

export const renameTripInputSchema = {
  trip_key: z.string().min(1).describe("The trip to rename."),
  title: z.string().describe("New trip title, 1 to 200 characters after trimming."),
};

export const renameTripDescription =
  "Renames the trip shown in the trip list and at the top of the itinerary.";

type Args = z.infer<z.ZodObject<typeof renameTripInputSchema>>;

export async function renameTrip(
  ctx: AppContext,
  args: Args,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  try {
    const title = args.title.trim();
    if (/\p{Surrogate}/u.test(title)) {
      throw new WanderlogValidationError("Trip title contains an unpaired surrogate.");
    }
    if (!title || [...title].length > 200) {
      throw new WanderlogValidationError("Trip title must be between 1 and 200 characters.");
    }
    const text = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const oldTitle = entry.snapshot.title;
      if (oldTitle === title) return `Trip is already titled "${title}" — no change made.`;

      await submit([{ p: ["title"], od: oldTitle, oi: title }]);
      if (entry.snapshot.title !== title) {
        throw new WanderlogError("Trip title change could not be verified", "stale_target");
      }
      return `Renamed trip: "${oldTitle}" → "${title}"`;
    });
    return { content: [{ type: "text", text }] };
  } catch (err) {
    const msg =
      err instanceof WanderlogError
        ? err.toUserMessage()
        : `Unexpected error: ${(err as Error).message}`;
    return { content: [{ type: "text", text: msg }], isError: true };
  }
}

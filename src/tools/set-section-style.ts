import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogValidationError, WanderlogError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import { resolveDay } from "../resolvers/day.js";
import type { TripPlan } from "../types.js";
import { findPlacesToVisitSection, submitOp } from "./shared.js";

export const setSectionStyleInputSchema = {
  trip_key: z.string().min(1),
  section: z.string().trim().min(1).optional().describe("Exact place list heading."),
  day: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Day number from list_sections (including undated days), or a unique ISO date."),
  color: z
    .string()
    .regex(/^#[a-fA-F0-9]{6}$/)
    .optional()
    .describe("Hex marker color, e.g. #3498db."),
  icon: z.enum(["map-marker", "bed", "airplane", "subway", "car"]).optional(),
};
export const setSectionStyleDescription =
  "Set the map marker color, icon or both for one place list or itinerary day. Supply exactly one of section and day.";
type Args = z.infer<z.ZodObject<typeof setSectionStyleInputSchema>>;

function resolveMarkerDay(trip: TripPlan, day: string) {
  // list_sections numbers every dayPlan, even those without a date.
  const days = trip.itinerary.sections.filter((s) => s.mode === "dayPlan");
  const ordinal = /^(?:day\s*)?(\d+)$/i.exec(day);
  if (ordinal) {
    const target = days[Number(ordinal[1]) - 1];
    if (!target)
      throw new WanderlogValidationError("Choose a day number from wanderlog_list_sections.");
    return target;
  }
  const target = resolveDay(trip, day);
  if (days.filter((s) => s.date === target.date).length !== 1)
    throw new WanderlogValidationError(
      "Several days share this date. Specify a day number from wanderlog_list_sections.",
    );
  return target;
}

export async function setSectionStyle(ctx: AppContext, args: Args) {
  try {
    const { trip_key, section, day, color, icon } = z
      .object(setSectionStyleInputSchema)
      .parse(args);
    if (!!section === !!day || (!color && !icon))
      throw new WanderlogValidationError(setSectionStyleDescription);
    return await submitOp(ctx, trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const sections = trip.itinerary.sections;
      const defaultIndex = findPlacesToVisitSection(trip)?.index;
      const matches = day
        ? [resolveMarkerDay(trip, day)]
        : sections.filter((s, index) => {
            if (s.mode !== "placeList") return false;
            const heading =
              index === defaultIndex ? "Places to visit" : s.heading.trim() || "(untitled list)";
            return heading.toLowerCase() === section?.toLowerCase();
          });
      const target = matches[0];
      if (matches.length !== 1 || !target || target.type !== "normal")
        throw new WanderlogValidationError(
          "Specify one unique place list heading or itinerary day.",
        );
      const index = sections.indexOf(target);
      const changes = { placeMarkerColor: color?.toLowerCase(), placeMarkerIcon: icon };
      const ops: Json0Op[] = [];
      for (const field of ["placeMarkerColor", "placeMarkerIcon"] as const) {
        const oi = changes[field],
          od = target[field];
        if (oi === undefined || oi === od) continue;
        const p = ["itinerary", "sections", index, field];
        ops.push(od === undefined ? { p, oi } : { p, oi, od });
      }
      if (ops.length) await submit(ops);
      const saved = entry.snapshot.itinerary.sections.find((s) => s.id === target.id);
      if (
        !saved ||
        (color && saved.placeMarkerColor !== changes.placeMarkerColor) ||
        (icon && saved.placeMarkerIcon !== icon)
      )
        throw new WanderlogError("Marker changes could not be verified.", "stale_target");
      return {
        content: [
          {
            type: "text" as const,
            text: ops.length ? "Updated section markers." : "Section markers already match.",
          },
        ],
      };
    });
  } catch (err) {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text:
            err instanceof WanderlogError
              ? err.toUserMessage()
              : "Invalid marker style or section.",
        },
      ],
    };
  }
}

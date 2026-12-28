import { WanderlogValidationError } from "../errors.js";
import {
  isPlaceBlock,
  isRentalCarBlock,
  isTransitBlock,
  type FlightBlock,
  type Section,
  type TripPlan,
} from "../types.js";
import type { OptimizationDay } from "./optimization-solver.js";
import { isValidDate, localClockMinutes } from "./shared.js";

const DAY = 1440;
type Endpoint = { date?: string; time?: string };
const dateStart = (date: string) => Date.parse(date + "T00:00Z") / 60_000;

function endpointMinute(endpoint: Endpoint | null | undefined, sectionDate: string | null) {
  const date = (endpoint?.date ?? sectionDate)?.slice(0, 10);
  const time = localClockMinutes(endpoint?.time);
  if (!date || !isValidDate(date) || time === undefined) return;
  return dateStart(date) + time;
}

export function reserveBookedTimes(
  trip: TripPlan,
  days: OptimizationDay[],
  selected: ReadonlySet<Section>,
) {
  const warnings = new Set<string>();
  function reserve(name: string, from: number, to: number) {
    let reservedUntil = from;
    for (const day of days) {
      const midnight = dateStart(day.date);
      const startMinute = Math.max(day.startMinute, reservedUntil - midnight);
      const endMinute = Math.min(day.endMinute, to - midnight);
      if (startMinute >= endMinute) continue;
      reservedUntil = midnight + endMinute;
      const entry = { name, startMinute, endMinute, durationMinutes: endMinute - startMinute };
      day.breaks = [...(day.breaks ?? []), entry];
      if (day.breaks.length > 4)
        throw new WanderlogValidationError(
          "A selected day has more than four meal or reservation intervals. Reduce the selected planning window.",
        );
    }
  }
  for (const section of trip.itinerary.sections) {
    for (const block of section.blocks) {
      if (!block) continue;
      if (!selected.has(section) && section.mode === "dayPlan" && isPlaceBlock(block)) {
        const start = localClockMinutes(block.startTime);
        const end = localClockMinutes(block.endTime);
        if (
          section.date &&
          isValidDate(section.date) &&
          start !== undefined &&
          end !== undefined &&
          end !== start
        ) {
          const midnight = dateStart(section.date);
          reserve(
            "Fixed visit on an unselected day",
            midnight + start,
            midnight + end + (end < start ? DAY : 0),
          );
        }
      } else if (block.type === "flight" || isTransitBlock(block)) {
        const { depart, arrive } = block as FlightBlock;
        const from = endpointMinute(depart, section.date);
        const to = endpointMinute(arrive, section.date);
        if (from !== undefined && to !== undefined && to > from) {
          reserve(`Fixed ${block.type} booking`, from, to);
        } else {
          warnings.add(
            "Some transport bookings have incomplete or reversed local times. Add their fixed intervals explicitly.",
          );
        }
      } else if (isRentalCarBlock(block)) {
        for (const booking of [block.pickUp, block.dropOff]) {
          const time = endpointMinute(booking, section.date);
          if (time !== undefined) reserve("Fixed rental car appointment", time, time + 1);
          else
            warnings.add(
              "Some rental car appointments have no usable time. Add their fixed intervals explicitly.",
            );
        }
      }
    }
  }
  if (days.some((day) => day.endMinute >= DAY)) {
    warnings.add(
      "Overnight times use the same local clock. Verify reservations that cross time zones.",
    );
  }
  return [...warnings];
}

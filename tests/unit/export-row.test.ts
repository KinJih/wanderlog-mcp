import { describe, expect, it } from "vitest";
import { exportRows } from "../../src/tools/export-row.ts";
import type { Block, Section, TripPlan } from "../../src/types.ts";
import { mixedBlocksTrip } from "../fixtures/mixed-blocks-trip.ts";

const first = "2025-11-13";
const middle = "2025-11-14";
const final = "2025-11-15";
const place = { name: "臺北車站", place_id: "taipei", formatted_address: "北平西路3號" };

function list(id: number, date: string | null, blocks: Block[], heading = "清單"): Section {
  return { id, date, heading, type: "normal", mode: date ? "dayPlan" : "placeList", blocks };
}

function trip(...sections: Section[]): TripPlan {
  return { ...mixedBlocksTrip, itinerary: { sections } };
}

describe("itinerary export rows", () => {
  it("keeps Unicode, section and item notes, and unscheduled items in itinerary order", () => {
    const sections = [
      {
        ...list(1, first, [{ type: "note", id: 11, text: { ops: [{ insert: "記得預約\n" }] } }]),
        text: { ops: [{ insert: "第一天" }] },
      },
      list(2, null, [
        { type: "place", id: 12, place },
        {
          type: "checklist",
          id: 13,
          title: "行李",
          items: [{ id: 14, checked: false, text: { ops: [{ insert: "護照" }] } }],
        },
        { type: "future-block", id: 15 },
      ]),
    ];
    const data = trip(...sections);
    const before = structuredClone(data);
    const rows = exportRows(data);
    expect(rows.map((row) => row.kind)).toEqual(["note", "note", "place", "checklist"]);
    expect(rows.map((row) => row.notes)).toEqual(["第一天", "記得預約", "", "[ ] 護照"]);
    expect(rows[2]).toMatchObject({ title: "臺北車站", address: "北平西路3號" });
    expect(exportRows(data, first, final)).toEqual(rows.slice(0, 2));
    expect(data).toEqual(before);
  });

  it("normalizes offset timestamps and local overnight times, and includes overlapping rows", () => {
    const data = trip(
      list(1, first, [
        { type: "place", id: 1, place, startTime: "23:45", endTime: "01:00" },
        {
          type: "place",
          id: 2,
          place,
          startTime: "2025-11-14T22:15:09+08:00",
          endTime: "2025-11-15T00:00:00+08:00",
        },
      ]),
    );
    expect(exportRows(data, middle, middle)).toMatchObject([
      { startDate: first, endDate: middle, startTime: "23:45", endTime: "01:00" },
      { startDate: middle, endDate: final, startTime: "22:15", endTime: "00:00" },
    ]);
    expect(exportRows(data, final, final)).toEqual([]);
  });

  it("includes all supported reservation types and omits private booking values", () => {
    const secret = "PrivateConfirmation";
    const data = trip(
      list(1, null, [
        {
          id: 1,
          type: "place",
          place,
          hotel: {
            checkIn: first,
            checkOut: final,
            confirmationNumber: secret,
            travelerNames: ["PrivateTraveler"],
          },
        },
        {
          id: 2,
          type: "flight",
          flightInfo: { airline: { iata: "XY" }, number: 123 },
          depart: { date: middle, time: "23:00", airport: { iata: "TPE" } },
          arrive: { date: final, time: "02:00", airport: { iata: "NRT" } },
          confirmationNumber: secret,
        },
        { id: 3, type: "train", carrier: "高鐵", depart: { place, date: first, time: "08:30" } },
        { id: 4, type: "bus", depart: { date: middle } },
        { id: 5, type: "ferry", depart: { date: middle } },
        {
          id: 6,
          type: "rentalCar",
          pickUp: { date: first, time: "10:00", place },
          dropOff: { date: middle, time: "15:00" },
        },
      ]),
    );
    const rows = exportRows(data);
    expect(rows.map(({ kind }) => kind)).toEqual([
      "hotel",
      "flight",
      "train",
      "bus",
      "ferry",
      "rentalCar",
    ]);
    expect(rows[1]).toMatchObject({
      title: "XY123 · TPE → NRT",
      startDate: middle,
      endDate: final,
    });
    expect(rows[2]).toMatchObject({ title: "高鐵 · 臺北車站", address: "北平西路3號" });
    expect(rows[5]).toMatchObject({
      startDate: first,
      endDate: middle,
      startTime: "10:00",
      endTime: "15:00",
    });
    expect(exportRows(data, final, final).map(({ kind }) => kind)).toEqual(["flight"]);
    expect(JSON.stringify(rows)).not.toMatch(/PrivateConfirmation|PrivateTraveler/);
  });

  it("keeps unique block UIDs stable across moves and makes duplicate IDs distinct", () => {
    const block = { id: 21, type: "place", place } as const;
    const left = trip(list(1, first, [block]), list(2, middle, []));
    const right = trip(list(1, first, []), list(2, middle, [block]));
    const leftUid = exportRows(left)[0]!.uid;
    expect(exportRows(right, middle, middle)[0]!.uid).toBe(leftUid);
    expect(leftUid).toMatch(/^[a-f0-9]{64}$/);
    const duplicate = exportRows(trip(list(1, first, [block, block]), list(2, middle, [block])));
    expect(new Set(duplicate.map(({ uid }) => uid)).size).toBe(3);
  });

  it("rejects invalid filter dates and accepts date-only imported bookings", () => {
    const data = trip(
      list(1, null, [{ id: 42, type: "ferry", depart: { date: "2025-11-14T00:00:00Z" } }]),
    );
    expect(exportRows(data, middle)).toMatchObject([{ kind: "ferry", startDate: middle }]);
    expect(() => exportRows(data, "2025-02-29")).toThrow("valid date range");
    expect(() => exportRows(data, final, first)).toThrow("valid date range");
  });
});

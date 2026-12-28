import { expect, it } from "vitest";
import { exportItineraryInputSchema, exportItinerary } from "../../src/tools/export-itinerary.ts";
import { bookingTrip, mockBookingContext, place } from "./helpers/booking-fixtures.ts";

function setup() {
  const trip = bookingTrip({
    type: "normal",
    blocks: [
      {
        type: "place",
        id: 2,
        place: { ...place('臺北, "101"'), formatted_address: "＝1+1" },
        text: { ops: [{ insert: "https://wanderlog.com/plan/private-edit" }] },
      },
      { type: "place", id: 3, place: place("<script>") },
    ],
  });
  const { ctx, entry, submit } = mockBookingContext(trip);
  ctx.config = { ...ctx.config, cookieHeader: "connect.sid=sample-session" };
  async function call(format: "csv" | "markdown" | "ics", cursor?: string) {
    return exportItinerary(
      ctx,
      exportItineraryInputSchema.parse({ trip_key: trip.key, format, page_size: 1, cursor }),
    );
  }
  return { call, entry, submit };
}
it.each(["=", "＝"])(
  "escapes formulas, CSV quotes and Markdown, and redacts private links (%s)",
  async (prefix) => {
    const { call, submit, entry } = setup();
    const block = entry.snapshot.itinerary.sections[0]!.blocks[0]!;
    if (block.type === "place" && "place" in block)
      (block.place as { formatted_address: string }).formatted_address = prefix + "1+1";
    const csv = JSON.parse((await call("csv")).content[0]!.text);
    expect(csv.text).toContain('臺北, ""101""');
    expect(csv.text).toContain("'" + prefix + "1+1");
    expect(csv.text).toContain("[redacted]");
    expect(csv.text).not.toContain("private-edit");
    const md = JSON.parse((await call("markdown")).content[0]!.text);
    const next = JSON.parse((await call("markdown", md.next_cursor)).content[0]!.text);
    expect(next.text).toContain("&lt;script&gt;");
    expect(next.next_cursor).toBeNull();
    expect(submit).not.toHaveBeenCalled();
  },
);
it("rejects a stale or incompatible cursor", async () => {
  const { call, entry } = setup();
  const { next_cursor } = JSON.parse((await call("csv")).content[0]!.text);
  expect((await call("markdown", next_cursor)).isError).toBe(true);
  entry.snapshot.itinerary.sections[0]!.blocks.reverse();
  expect((await call("csv", next_cursor)).isError).toBe(true);
});

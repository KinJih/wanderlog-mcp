// Adapted from lgf2111/wanderlog-mcp commit f8f23d3 (MIT).
import { describe, expect, it } from "vitest";
import { renameTrip } from "../../src/tools/rename-trip.ts";
import { queenstownTrip } from "../fixtures/queenstown-trip.ts";
import { mockBookingContext } from "./helpers/booking-fixtures.ts";

describe("renameTrip", () => {
  it("submits one trimmed title replacement", async () => {
    const { ctx, entry, submit } = mockBookingContext(queenstownTrip);
    const result = await renameTrip(ctx, { trip_key: "k", title: "  Winter break " });
    expect(result.isError).toBeUndefined();
    expect(submit).toHaveBeenCalledExactlyOnceWith([
      { p: ["title"], od: queenstownTrip.title, oi: "Winter break" },
    ]);
    expect(entry.snapshot.title).toBe("Winter break");
  });

  it("skips an unchanged title after trimming", async () => {
    const { ctx, submit } = mockBookingContext(queenstownTrip);
    const result = await renameTrip(ctx, { trip_key: "k", title: ` ${queenstownTrip.title} ` });
    expect(result.content[0]!.text).toContain("no change");
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(["   ", "x".repeat(201)])("rejects invalid title length (case %#)", async (title) => {
    const { ctx, submit } = mockBookingContext(queenstownTrip);
    expect((await renameTrip(ctx, { trip_key: "k", title })).isError).toBe(true);
    expect(submit).not.toHaveBeenCalled();
  });
});

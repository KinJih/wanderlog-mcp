import { addHotel } from "../../src/tools/add-hotel.ts";
import { bookingTrip, mockBookingContext } from "./helpers/booking-fixtures.ts";
import { describe, expect, it, vi } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import { addSection } from "../../src/tools/add-section.ts";
import { renameTrip } from "../../src/tools/rename-trip.ts";
import { runWithPreview } from "../../src/tools/preview.ts";
import { submitOp } from "../../src/tools/shared.ts";
import type { ToolResult } from "../../src/types.ts";
import { checklistTrip } from "../fixtures/checklist-trip.ts";

function fixture() {
  const entry = { snapshot: structuredClone(checklistTrip), version: 1 };
  const client = {
    isSubscribed: true,
    version: 1,
    submit: vi.fn(async () => {
      client.version++;
    }),
  };
  const ctx = {
    userId: 1,
    pool: { get: () => client },
    tripCache: {
      getEntry: async () => entry,
      applyLocalOp: vi.fn((_: string, ops: Json0Op[], version: number) => {
        entry.snapshot = applyOp(entry.snapshot, ops);
        entry.version = version;
      }),
      invalidate: vi.fn(),
    },
  } as unknown as AppContext;
  function rename(token?: string, title = "臺北") {
    const args = { trip_key: checklistTrip.key, title };
    return runWithPreview(ctx, "rename", { ...args, preview: !token, preview_token: token }, () =>
      renameTrip(ctx, args),
    );
  }
  return { ctx, entry, client, rename };
}
function token(result: ToolResult) {
  const match = /preview_token: ([a-f0-9]{64})/.exec(result.content[0]!.text);
  expect(match).toBeTruthy();
  return match![1]!;
}

describe("submitOp preview", () => {
  it("simulates the verified result while isolating the shared cache", async () => {
    const { ctx, entry, client, rename } = fixture();
    const result = await rename();
    expect(result.content[0]!.text).toContain("Trip to Barcelona → 臺北");
    expect(result.content[0]!.text).not.toContain(checklistTrip.key);
    expect(entry.snapshot).toEqual(checklistTrip);
    expect(client.submit).not.toHaveBeenCalled();
    expect(ctx.tripCache.applyLocalOp).not.toHaveBeenCalled();
    expect(ctx.tripCache.invalidate).not.toHaveBeenCalled();
    const key = token(result);
    expect((await rename(key)).isError).toBeFalsy();
    expect(entry.snapshot.title).toBe("臺北");
    expect((await rename(key)).isError).toBe(true);
    expect(client.submit).toHaveBeenCalledTimes(1);
  });
  it("preserves handler validation and no-ops", async () => {
    const { rename, client } = fixture();
    expect((await rename(undefined, " ")).isError).toBe(true);
    expect((await rename(undefined, checklistTrip.title)).content[0]!.text).toContain(
      "No changes planned",
    );
    expect(client.submit).not.toHaveBeenCalled();
  });
  it("refuses changes to the input, user, snapshot or version", async () => {
    const { ctx, entry, client, rename } = fixture();
    const key = token(await rename());
    expect((await rename(key, "Different")).isError).toBe(true);
    ctx.userId = 2;
    expect((await rename(key)).isError).toBe(true);
    ctx.userId = 1;
    entry.snapshot.title = "Changed";
    expect((await rename(key)).isError).toBe(true);
    entry.snapshot.title = checklistTrip.title;
    entry.version = client.version = 2;
    expect((await rename(key)).isError).toBe(true);
    expect(client.submit).not.toHaveBeenCalled();
  });
  it("rejects expired approvals", async () => {
    const { client, rename } = fixture();
    const key = token(await rename());
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 601000);
    try {
      expect((await rename(key)).isError).toBe(true);
      expect(client.submit).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });
  it("accepts a newly allocated section ID on commit", async () => {
    const { ctx, entry } = fixture();
    const args = { trip_key: checklistTrip.key, heading: "台灣美食" };
    const add = (key?: string) =>
      runWithPreview(ctx, "add", { ...args, preview: !key, preview_token: key }, () =>
        addSection(ctx, args),
      );
    const key = token(await add());
    expect((await add(key)).isError).toBeFalsy();
    expect(entry.snapshot.itinerary.sections.at(-1)!.heading).toBe(args.heading);
  });
  it("keeps parallel writes out of preview context", async () => {
    const { ctx, entry, client, rename } = fixture();
    const [preview, write] = await Promise.all([
      rename(),
      renameTrip(ctx, { trip_key: checklistTrip.key, title: "Actual" }),
    ]);
    expect(write.isError).toBeFalsy();
    expect(preview.content[0]!.text).toContain("Preview");
    expect(entry.snapshot.title).toBe("Actual");
    expect(client.submit).toHaveBeenCalledTimes(1);
  });
  it("checks the live version again after asynchronous planning", async () => {
    const { ctx, client, entry } = fixture();
    await expect(
      runWithPreview(ctx, "test", { preview: true }, async () => {
        await submitOp(ctx, checklistTrip.key, async (_, submit) => {
          entry.version = client.version = 2;
          await submit([{ p: ["title"], oi: "Ignored" }]);
        });
        return { content: [] };
      }),
    ).rejects.toThrow("Trip changed");
    expect(client.submit).not.toHaveBeenCalled();
  });
  it("does not expose removed booking or attachment data", async () => {
    const { ctx, entry } = fixture();
    const block = entry.snapshot.itinerary.sections[1]!.blocks[0]!;
    Object.assign(block, {
      hotel: { confirmationNumber: "Secret", travelerNames: ["Name"] },
      imageKeys: ["ImageKey"],
    });
    const result = await runWithPreview(ctx, "remove", { preview: true }, async () => {
      await submitOp(ctx, checklistTrip.key, async (_, submit) => {
        const next = await submit([{ p: ["itinerary", "sections", 1, "blocks", 0], ld: block }], {
          refreshOnVersionChange: true,
        });
        expect(next.itinerary.sections[1]!.blocks).toHaveLength(0);
      });
      return { content: [{ type: "text", text: "Secret" }] };
    });
    expect(result.content[0]!.text).toContain("La Sagrada Familia → absent");
    expect(result.content[0]!.text).not.toMatch(/Secret|Name|ImageKey|ChIJsagrada/);
  });
});

it("shows the resolved hotel and approves a newly generated hotel section", async () => {
  const { ctx, submit } = mockBookingContext(bookingTrip());
  const args = {
    trip_key: "k",
    hotel: "Test Hotel",
    check_in: "2026-05-06",
    check_out: "2026-05-08",
  };
  const run = (approval?: string) =>
    runWithPreview(ctx, "hotel", { ...args, preview: !approval, preview_token: approval }, () =>
      addHotel(ctx, args),
    );
  const result = await run();
  expect(result.content[0]!.text).toContain("Test Hotel");
  expect(submit).not.toHaveBeenCalled();
  expect((await run(token(result))).isError).toBeFalsy();
  expect(submit).toHaveBeenCalledOnce();
});

it.each([true, false])("does not echo private validation or no-op text (%s)", async (isError) => {
  const { ctx } = fixture();
  const result = await runWithPreview(ctx, "note", { preview: true }, async () => ({
    isError,
    content: [{ type: "text", text: "private snippet" }],
  }));
  expect(result.content[0]!.text).not.toContain("private snippet");
});

it("requires a token for explicit approval", async () => {
  const { ctx } = fixture();
  const handler = vi.fn();
  expect((await runWithPreview(ctx, "rename", { preview: false }, handler)).isError).toBe(true);
  expect(handler).not.toHaveBeenCalled();
});
it("identifies flights and changed attachments without exposing filenames", async () => {
  const flight = (number: number) => ({
    type: "flight" as const,
    id: 88,
    flightInfo: { airline: { iata: "XY" }, number },
    attachments: [{ name: "secret" + number }],
  });
  const { ctx } = mockBookingContext(bookingTrip({ type: "flights", blocks: [flight(123)] }));
  const result = await runWithPreview(ctx, "flight", { preview: true }, async () => {
    await submitOp(ctx, "k", async (_, submit) =>
      submit([{ p: ["itinerary", "sections", 0, "blocks", 0], ld: flight(123), li: flight(456) }]),
    );
    return { content: [] };
  });
  expect(result.content[0]!.text).toMatch(/XY123.*XY456.*attachments/);
  expect(result.content[0]!.text).not.toContain("secret");
});

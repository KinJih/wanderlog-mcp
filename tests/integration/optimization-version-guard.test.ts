import { isDeepStrictEqual } from "node:util";
import { expect, it, vi } from "vitest";
import { createContext } from "../../src/context.ts";
import { buildNoteBlock, submitOp } from "../../src/tools/shared.ts";
import { isPlaceBlock } from "../../src/types.ts";
import { withPrivateTrip } from "./helpers/disposable.ts";

function rejectionKind(reason: unknown): string {
  const code = typeof reason === "object" && reason && "code" in reason ? reason.code : undefined;
  if (
    code === "ws_op_rejected" &&
    reason instanceof Error &&
    reason.message === "Conflict from simultaneous commit"
  ) {
    return "simultaneous_commit_conflict";
  }
  switch (code) {
    case "rate_limited":
    case "stale_target":
    case "ws_op_rejected":
    case "submit_timeout":
    case "ws_closed":
    case "ws_not_open":
    case "ws_rejected":
    case "write_saved_unverified":
      return code;
    default:
      return "unclassified";
  }
}

it("observes how ShareDB handles a write from an outdated snapshot version", async () => {
  const ctx = createContext();
  let stage = "designated fixture identity";
  try {
    const fixtureKey = process.env.WANDERLOG_TRIP_KEY;
    if (!fixtureKey) throw new Error("Missing designated fixture.");
    const [user, trips, { tripPlan, geos }] = await Promise.all([
      ctx.rest.getUser(),
      ctx.rest.listTrips(),
      ctx.rest.getTripWithResources(fixtureKey),
    ]);
    const fixtureMatches = trips.filter((trip) => trip.title === "MCP Development Test");
    expect(
      fixtureMatches.length === 1 &&
        fixtureMatches[0]?.key === fixtureKey &&
        fixtureMatches[0]?.id === tripPlan.id &&
        tripPlan.key === fixtureKey &&
        tripPlan.title === "MCP Development Test" &&
        tripPlan.userId === user.id &&
        tripPlan.privacy === "private" &&
        tripPlan.startDate === "2027-04-12" &&
        tripPlan.endDate === "2027-04-14" &&
        geos.some((geo) => /^taipei(?: city)?$/i.test(geo.name)) &&
        tripPlan.itinerary.sections.some((section) =>
          section.blocks.some(
            (block) =>
              block && isPlaceBlock(block) && block.place.name === "Taipei 101 Shopping center",
          ),
        ),
    ).toBe(true);
    ctx.userId = user.id;

    stage = "separate submit queues";
    // Separate module instances model two processes, each with its own submit mutex.
    vi.resetModules();
    const { submitOp: secondSubmit } = await import("../../src/tools/shared.ts");
    const { createContext: createSecondContext } = await import("../../src/context.ts");
    expect(secondSubmit).not.toBe(submitOp);
    const other = createSecondContext();
    other.userId = user.id;

    try {
      stage = "private disposable trip setup";
      let persistedCount = 0;
      let acknowledgedCount = 0;
      let rejections: string[] = [];
      await withPrivateTrip(ctx, "OPTIMIZATION_VERSION", async (tripKey, read) => {
        const verified = await read();
        const [a, b] = await Promise.all([
          ctx.tripCache.getEntry(tripKey),
          other.tripCache.getEntry(tripKey),
        ]);
        const version = a.version;
        expect(a.client !== b.client && b.version === version).toBe(true);
        expect(
          [a, b].every(
            ({ client, snapshot }) =>
              client.isSubscribed &&
              snapshot.key === tripKey &&
              snapshot.id === verified.id &&
              snapshot.title === verified.title &&
              snapshot.userId === user.id &&
              snapshot.privacy === "private",
          ),
        ).toBe(true);
        const subjects = [
          { context: ctx, submit: submitOp, date: "2095-12-01", attemptVersions: [] as number[] },
          {
            context: other,
            submit: secondSubmit,
            date: "2095-12-02",
            attemptVersions: [] as number[],
          },
        ].map((subject, i) => ({
          ...subject,
          note: buildNoteBlock(user.id, `Version check ${i + 1}`),
        }));

        const ids = new Set(
          verified.itinerary.sections.flatMap(({ blocks }) => blocks.map((block) => block?.id)),
        );
        expect(subjects.every(({ note }) => typeof note.id === "number" && !ids.has(note.id))).toBe(
          true,
        );
        expect(new Set(subjects.map(({ note }) => note.id)).size).toBe(subjects.length);

        const [first, second] = subjects;
        if (!first || !second) throw new Error("Missing disposable write targets.");
        function submitNote(
          { context, submit, date, note, attemptVersions }: (typeof subjects)[number],
          afterSending?: () => void,
        ) {
          return submit(context, tripKey, (entry, send) => {
            const sections = entry.snapshot.itinerary.sections;
            const matches = sections.filter(
              (section) => section.mode === "dayPlan" && section.date === date,
            );
            const [section] = matches;
            if (matches.length !== 1 || !section || entry.version !== version) {
              throw new Error("Unexpected disposable day or submission version.");
            }
            const index = sections.indexOf(section);
            return send(
              [
                {
                  p: ["itinerary", "sections", index, "blocks", section.blocks.length],
                  li: note,
                },
              ],
              {
                refreshOnVersionChange: true,
                beforeAttempt: () => {
                  if (
                    !entry.client.isSubscribed ||
                    entry.client.version !== version ||
                    entry.version !== version
                  ) {
                    throw new Error("Disposable subscription changed before sending.");
                  }
                  attemptVersions.push(entry.client.version);
                  // submitOp sends synchronously after beforeAttempt returns.
                  if (afterSending) queueMicrotask(afterSending);
                },
              },
            );
          });
        }

        stage = "old-version subscription setup";
        // Keep the second client connected while withholding the first update
        // from its receive queue. Both writes still use the normal submit path.
        const socket = b.client["ws"];
        if (!socket) throw new Error("Missing disposable WebSocket.");
        socket.pause();
        let secondOutcome: PromiseSettledResult<unknown>;
        try {
          stage = "first write and persisted note";
          await submitNote(first);
          const afterFirst = await read();
          expect(
            afterFirst.itinerary.sections.some(
              (section) =>
                section.date === first.date &&
                section.blocks.some((block) => isDeepStrictEqual(block, first.note)),
            ),
          ).toBe(true);

          stage = "outdated version submission";
          expect(
            b.client.isSubscribed && b.version === version && b.client.version === version,
          ).toBe(true);
          [secondOutcome] = await Promise.allSettled([submitNote(second, () => socket.resume())]);
        } finally {
          socket.resume();
        }
        const outcomes: PromiseSettledResult<unknown>[] = [
          { status: "fulfilled", value: undefined },
          secondOutcome,
        ];
        expect(subjects.every(({ attemptVersions }) => attemptVersions[0] === version)).toBe(true);
        const accepted = outcomes.map((outcome) => outcome.status === "fulfilled");
        acknowledgedCount = accepted.filter(Boolean).length;
        rejections = outcomes.flatMap((outcome) =>
          outcome.status === "rejected" ? [rejectionKind(outcome.reason)] : [],
        );

        stage = "REST and fresh WebSocket snapshot comparison";
        const saved = await read();
        stage = "persisted note comparison";
        const persisted = subjects.map(({ date, note }) => {
          const matches = saved.itinerary.sections.flatMap((section) =>
            section.blocks
              .filter((block) => block?.id === note.id)
              .map((block) => ({ date: section.date, block })),
          );
          if (matches.length === 0) return false;
          expect(
            matches.length === 1 &&
              matches[0]?.date === date &&
              isDeepStrictEqual(matches[0]?.block, note),
          ).toBe(true);
          return true;
        });
        persistedCount = persisted.filter(Boolean).length;
        stage = "acknowledgment comparison";
        expect(persisted.some(Boolean) && accepted.every((ack, i) => !ack || persisted[i])).toBe(
          true,
        );
        stage = "private disposable trip cleanup";
      });
      console.info(
        `ShareDB persisted ${persistedCount}/2 writes from the same version, with ${acknowledgedCount}/2 successful client submits.`,
      );
      if (rejections.length) console.info(`Reported client errors: ${rejections.join(", ")}.`);
    } finally {
      other.pool.closeAll();
    }
  } catch {
    throw new Error(`ShareDB version check failed during ${stage}.`);
  } finally {
    ctx.pool.closeAll();
  }
}, 180_000);

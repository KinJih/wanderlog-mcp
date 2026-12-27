import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getViewLink,
  inviteCollaborator,
  listCollaborators,
  removeCollaborator,
} from "../../src/tools/collaboration.ts";
import { RestClient } from "../../src/transport/rest.ts";
import { bookingTrip, mockBookingContext } from "./helpers/booking-fixtures.ts";

const trip_key = "example";
const owner = { id: 1, username: "owner" };
const editor = { id: 2, username: "friend" };
const invite = { trip_key, email: "friend@example.com", confirm: true as const };
const remove = { trip_key, username: "@Friend", confirm: true as const };
const config = {
  baseUrl: "https://wanderlog.test",
  wsBaseUrl: "wss://wanderlog.test",
  cookieHeader: "",
  userAgent: "test",
};
function setup(id = 1) {
  const t = {
    ...bookingTrip(),
    userId: owner.id,
    key: trip_key,
    editKey: "edit",
    suggestKey: "suggest",
    editors: [owner, editor],
    contributors: [owner, { id: 3, username: "former" }],
  };
  const fake = mockBookingContext(t);
  const api = {
    getTrip: vi.fn(async () => t),
    listInvites: vi.fn<() => Promise<unknown[]>>(async () => []),
    inviteEditor: vi.fn(async () => {}),
    removeCollaborator: vi.fn(async () => {}),
    createViewKey: vi.fn(async () => "view"),
  };
  Object.assign(fake.ctx.rest, api);
  Object.assign(fake.ctx, { userId: id, config });
  return { ...fake, api, t };
}
describe("collaboration permissions", () => {
  it("reports incomplete rosters without inventing current access", async () => {
    const { ctx, t } = setup();
    Object.assign(t, { contributors: [], editors: undefined });
    const result = await listCollaborators(ctx, { trip_key });
    expect(result.content[0]!.text).toContain("Owner (you)");
    expect(result.content[0]!.text).toContain("Editor roster unavailable");
  });
  it.each([
    invite.email,
    { invitee: { email: invite.email } },
    { unexpected: "unknown" },
    { email: "other@example.com", inviteeEmail: invite.email },
  ])("does not resend to ambiguous or pending recipients %j", async (recipient) => {
    const { ctx, api } = setup();
    api.listInvites.mockResolvedValue([recipient]);
    expect((await inviteCollaborator(ctx, invite)).isError).toBe(true);
    expect(api.inviteEditor).not.toHaveBeenCalled();
  });
  it("rejects empty and conflicting editor identities", async () => {
    const { ctx, t, api } = setup();
    t.editors.push({ id: 4, username: "" });
    expect((await removeCollaborator(ctx, { ...remove, username: "@" })).isError).toBe(true);
    t.editors.push({ id: editor.id, username: "another" });
    expect((await removeCollaborator(ctx, remove)).isError).toBe(true);
    expect(api.removeCollaborator).not.toHaveBeenCalled();
  });
  it("does not infer acceptance status from an ID-only invitation alongside an editor", async () => {
    const { ctx, api } = setup();
    api.listInvites.mockResolvedValue([{ id: 42 }]);
    const text = (await listCollaborators(ctx, { trip_key })).content[0]!.text;
    expect(text).toContain("@friend (editor)");
    expect(text).toContain("Invitation records (1) — acceptance status unknown");
    expect(text).not.toMatch(/pending/i);
  });
  it("keeps expense contributors separate from current editors", async () => {
    const { ctx, api } = setup();
    api.listInvites.mockResolvedValue([{ inviteeEmail: "One@example.com" }, { invitee: {} }]);
    const text = (await listCollaborators(ctx, { trip_key })).content[0]!.text;
    expect(text).toContain("@owner (owner, you)");
    expect(text).toContain("@friend (editor)");
    expect(text).not.toContain("former");
    expect(text).toContain("one@example.com");
    expect(text).toContain("unidentified recipient");
  });
  it.each([2, 3, 99])(
    "restricts private invitation and permission operations for user %i",
    async (id) => {
      const { ctx, api } = setup(id);
      const roster = await listCollaborators(ctx, { trip_key });
      expect(!!roster.isError).toBe(id !== 2);
      expect((await inviteCollaborator(ctx, invite)).isError).toBe(true);
      expect((await getViewLink(ctx, { trip_key })).isError).toBe(true);
      expect((await removeCollaborator(ctx, remove)).isError).toBe(true);
      for (const fn of [
        api.listInvites,
        api.inviteEditor,
        api.createViewKey,
        api.removeCollaborator,
      ])
        expect(fn).not.toHaveBeenCalled();
    },
  );
  it("rejects mismatched trips", async () => {
    const { ctx, api, t } = setup();
    t.key = "another";
    expect((await inviteCollaborator(ctx, invite)).isError).toBe(true);
    expect(api.inviteEditor).not.toHaveBeenCalled();
  });
  it("requires explicit confirmation before sending or removing", async () => {
    const { ctx, api } = setup();
    expect(
      (await inviteCollaborator(ctx, { ...invite, confirm: undefined as never })).isError,
    ).toBe(true);
    expect(
      (await removeCollaborator(ctx, { ...remove, confirm: undefined as never })).isError,
    ).toBe(true);
    expect(api.getTrip).not.toHaveBeenCalled();
  });
  it("rejects duplicate invitations regardless of case", async () => {
    const { ctx, api } = setup();
    api.listInvites.mockResolvedValue([{ email: " FRiend@example.com " }]);
    expect((await inviteCollaborator(ctx, invite)).isError).toBe(true);
    expect(api.inviteEditor).not.toHaveBeenCalled();
  });
  it("confirms a matching invitation record without claiming delivery", async () => {
    const { ctx, api } = setup();
    api.listInvites
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ inviteeEmail: invite.email.toUpperCase() }]);
    const result = await inviteCollaborator(ctx, invite);
    expect(result.isError).toBeFalsy();
    expect(result.content[0]!.text).toContain("Invitation recorded");
    expect(result.content[0]!.text).toContain("delivery is unverified");
    expect(api.inviteEditor).toHaveBeenCalledTimes(1);
  });
  it.each(["empty", "unrelated", "failed"])(
    "does not claim success or retry when invite readback is %s",
    async (state) => {
      const { ctx, api } = setup();
      api.listInvites.mockResolvedValueOnce([]);
      if (state === "failed") api.listInvites.mockRejectedValueOnce(new Error("private"));
      if (state === "unrelated") api.listInvites.mockResolvedValueOnce(["other@example.com"]);
      const result = await inviteCollaborator(ctx, invite);
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain("Do not resend");
      expect(api.listInvites).toHaveBeenCalledTimes(2);
      expect(api.inviteEditor).toHaveBeenCalledTimes(1);
    },
  );
  it("reports a new ID-only invitation without inferring a recipient or retrying", async () => {
    const { ctx, api } = setup();
    api.listInvites.mockResolvedValueOnce([]).mockResolvedValue([{ id: 42 }]);
    const result = await inviteCollaborator(ctx, invite);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("count increased");
    expect(result.content[0]!.text).toContain("Do not resend");
    expect((await inviteCollaborator(ctx, invite)).isError).toBe(true);
    expect(api.inviteEditor).toHaveBeenCalledTimes(1);
  });
  it("sends to one address on confirmation and never auto-retries a failed send", async () => {
    const { ctx, api } = setup();
    api.inviteEditor.mockRejectedValueOnce(new Error("private"));
    const r = await inviteCollaborator(ctx, { ...invite, message: "Join" });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).not.toContain("private");
    expect(api.inviteEditor).toHaveBeenCalledTimes(1);
    expect(api.inviteEditor).toHaveBeenCalledWith(trip_key, invite.email, "Join");
  });
  it.each(["owner", "former", "fri", "friend"])(
    "rejects an owner, missing editor or ambiguous match %s",
    async (username) => {
      const { ctx, t, api } = setup();
      t.editors.push({ id: 8, username: "FRIEND" });
      expect((await removeCollaborator(ctx, { ...remove, username })).isError).toBe(true);
      expect(api.removeCollaborator).not.toHaveBeenCalled();
    },
  );
  it("checks the roster after removing exactly one editor and invalidates stale data", async () => {
    const { ctx, api, t, cache } = setup();
    api.getTrip.mockResolvedValueOnce(t).mockResolvedValueOnce({ ...t, editors: [owner] });
    expect((await removeCollaborator(ctx, remove)).isError).toBeFalsy();
    expect(api.removeCollaborator).toHaveBeenCalledWith(trip_key, editor.id);
    expect(cache.invalidate).toHaveBeenCalledWith(trip_key);
  });
  it("reports an unverified removal when the editor remains", async () => {
    const { ctx, cache } = setup();
    expect((await removeCollaborator(ctx, remove)).isError).toBe(true);
    expect(cache.invalidate).toHaveBeenCalledWith(trip_key);
  });
  it("hides notes and reservations by default, then honors explicit options", async () => {
    const { ctx, api } = setup();
    const result = await getViewLink(ctx, { trip_key });
    expect(result.content[0]!.text).toContain("/view/view");
    expect(api.createViewKey).toHaveBeenCalledWith(trip_key, false, false);
    await getViewLink(ctx, { trip_key, show_notes: true, show_reservations: true });
    expect(api.createViewKey).toHaveBeenLastCalledWith(trip_key, true, true);
  });
  it.each(["edit", "suggest", trip_key])(
    "does not hand out elevated keys as read-only links (%s)",
    async (key) => {
      const { ctx, api } = setup();
      api.createViewKey.mockResolvedValue(key);
      expect((await getViewLink(ctx, { trip_key })).isError).toBe(true);
    },
  );
});
describe("collaboration API envelopes", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("submits one typed email invite without a custom message and verifies the pending recipient", async () => {
    const { ctx, t } = setup();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ success: true, tripPlan: t }))
      .mockResolvedValueOnce(Response.json({ success: true, data: [] }))
      .mockResolvedValueOnce(Response.json({ success: true }))
      .mockResolvedValueOnce(
        Response.json({
          success: true,
          data: [{ invitee: { type: "email", email: invite.email } }],
        }),
      );
    vi.stubGlobal("fetch", fetch);
    ctx.rest = new RestClient(config);
    const result = await inviteCollaborator(ctx, invite);
    expect(result.isError).toBeFalsy();
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(fetch).toHaveBeenNthCalledWith(
      3,
      config.baseUrl + "/api/tripPlans/example/invite",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ invitees: [{ type: "email", email: invite.email }], message: "" }),
      }),
    );
  });
  it("rejects unconfirmed trip identities before integration writes", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const rest = new RestClient(config);
    for (const response of [
      { success: false, data: { key: "sample", id: 10 } },
      { success: true, data: { key: "", id: 1 } },
      { success: true, data: { key: "sample" } },
    ]) {
      fetch.mockResolvedValueOnce(Response.json(response));
      await expect(
        rest.createTrip({ geoIds: [1], startDate: "2099-01-01", endDate: "2099-01-02" }),
      ).rejects.toThrow("not confirmed");
    }
  });
  it("uses the intended requests and checks response data", async () => {
    const fetch = vi.fn().mockImplementation(async () => Response.json({ success: true }));
    vi.stubGlobal("fetch", fetch);
    const rest = new RestClient(config);
    await rest.inviteEditor("a/b", invite.email, "hello");
    expect(fetch).toHaveBeenCalledWith(
      config.baseUrl + "/api/tripPlans/a%2Fb/invite",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          invitees: [{ type: "email", email: invite.email }],
          message: "hello",
        }),
      }),
    );
    await rest.removeCollaborator(trip_key, editor.id);
    expect(fetch).toHaveBeenLastCalledWith(
      config.baseUrl + "/api/tripPlans/example/collaborator",
      expect.objectContaining({ method: "DELETE", body: '{"userId":2}' }),
    );
    await expect(rest.listInvites(trip_key)).rejects.toThrow();
    await expect(rest.createViewKey(trip_key, false, false)).rejects.toThrow();
    fetch.mockResolvedValueOnce(Response.json({ success: true, data: "view" }));
    expect(await rest.createViewKey(trip_key, false, true)).toBe("view");
    expect(fetch).toHaveBeenLastCalledWith(
      config.baseUrl + "/api/tripPlans/example/shareKey",
      expect.objectContaining({
        method: "POST",
        body: '{"permissions":{"showNotes":false,"showReservations":true}}',
      }),
    );
    fetch.mockResolvedValueOnce(Response.json({ success: false }));
    await expect(rest.inviteEditor(trip_key, invite.email, "")).rejects.toThrow();
  });
});

// Collaboration workflow inspired by ajivatthamaka/wanderlog-mcp 5a43e2e (MIT).
import { z } from "zod";
import type { AppContext } from "../context.js";
import type { ToolResult, TripPlan } from "../types.js";
import { WanderlogValidationError } from "../errors.js";
import { inline, budgetText } from "./expenses-shared.js";
import { requireUserId, submitOp } from "./shared.js";

const trip_key = z.string().trim().min(1);
export const listCollaboratorsInputSchema = { trip_key };
export const inviteCollaboratorInputSchema = {
  trip_key,
  email: z.string().trim().email().describe("One recipient who should be able to edit this trip."),
  message: z.string().max(1000).optional(),
  confirm: z
    .literal(true)
    .describe("Only after the user approves sending an edit invitation to this address."),
};
export const removeCollaboratorInputSchema = {
  trip_key,
  username: z
    .string()
    .trim()
    .min(1)
    .describe("Exact editor username from wanderlog_list_collaborators."),
  confirm: z.literal(true).describe("Only after the user approves removing this editor's access."),
};
export const getViewLinkInputSchema = {
  trip_key,
  show_notes: z.boolean().optional().describe("Include notes. Defaults to false."),
  show_reservations: z
    .boolean()
    .optional()
    .describe("Include bookings and confirmation details. Defaults to false."),
};
export const listCollaboratorsDescription =
  "List the owner and current editors. The owner also sees invitation records. Use wanderlog_list_members for expense participants.";
export const inviteCollaboratorDescription =
  "Send one real email invitation to edit a trip you own. The recipient can edit after accepting. For view-only access use wanderlog_get_view_link.";
export const removeCollaboratorDescription =
  "Remove a named editor from a trip you own. This does not revoke existing share links. Confirm the exact username before proceeding.";
export const getViewLinkDescription =
  "Get a view-only link for a trip you own. Anyone with this link can view the shared content. This does not send it, change existing links or downgrade editors.";
const success = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const fail = (text: string): ToolResult => ({ isError: true, ...success(text) });
type Input<S extends z.ZodRawShape> = z.infer<z.ZodObject<S>>;
function inviteEmail(invite: unknown) {
  const data =
    invite && typeof invite === "object"
      ? (invite as Record<string, unknown>)
      : ({ email: invite } as Record<string, unknown>);
  const nested =
    data.invitee && typeof data.invitee === "object"
      ? (data.invitee as Record<string, unknown>).email
      : data.invitee;
  const emails = new Set<string>();
  for (const value of [data.email, data.inviteeEmail, nested]) {
    if (typeof value === "string" && z.email().safeParse(value.trim()).success)
      emails.add(value.trim().toLowerCase());
  }
  return emails.size === 1 ? [...emails][0] : undefined;
}

export async function checkedTrip(ctx: AppContext, key: string, ownerOnly: boolean) {
  const id = requireUserId(ctx);
  const trip = await ctx.rest.getTrip(key);
  if (
    trip.key !== key ||
    (trip.userId !== id && (ownerOnly || !trip.editors?.some((e) => e.id === id)))
  )
    throw new WanderlogValidationError(
      ownerOnly ? "Only the trip owner can manage access." : "Use a trip you own or edit.",
    );
  return trip;
}
export async function listCollaborators(
  ctx: AppContext,
  args: Input<typeof listCollaboratorsInputSchema>,
): Promise<ToolResult> {
  try {
    const t = await checkedTrip(ctx, args.trip_key, false);
    const people = new Map((t.editors ?? []).map((e) => [e.id, e]));
    const owner = t.contributors?.find((c) => c.id === t.userId);
    if (owner) people.set(owner.id, owner);
    const lines = [`Trip access for "${inline(t.title)}"`];
    if (!people.has(t.userId))
      lines.push(`- Owner${t.userId === ctx.userId ? " (you)" : ""}, username unavailable`);
    if (!Array.isArray(t.editors)) lines.push("Editor roster unavailable.");
    for (const p of people.values())
      lines.push(
        `- @${inline(p.username, 200)} (${p.id === t.userId ? "owner" : "editor"}${p.id === ctx.userId ? ", you" : ""})`,
      );
    if (t.userId === ctx.userId) {
      const invitations = await ctx.rest.listInvites(args.trip_key);
      lines.push(
        `Invitation records (${invitations.length}) — acceptance status unknown`,
        ...invitations.map((p) => "- " + (inviteEmail(p) ?? "unidentified recipient")),
      );
    }
    return success(budgetText(lines.join("\n")));
  } catch {
    return fail("Could not verify collaborators. Check trip access and authentication.");
  }
}

async function ownerAction(
  ctx: AppContext,
  key: string,
  action: (trip: TripPlan) => Promise<ToolResult>,
) {
  try {
    // These operations use dedicated REST endpoints, serialized with itinerary mutations.
    return await submitOp(ctx, key, async () => action(await checkedTrip(ctx, key, true)));
  } catch (err) {
    return fail(
      err instanceof WanderlogValidationError
        ? err.message
        : "Wanderlog did not confirm this action. Check current access before retrying.",
    );
  }
}
export async function inviteCollaborator(
  ctx: AppContext,
  input: Input<typeof inviteCollaboratorInputSchema>,
) {
  const parsed = z.object(inviteCollaboratorInputSchema).safeParse(input);
  if (!parsed.success) return fail("Confirm the recipient and provide one valid email address.");
  const { trip_key, email, message } = parsed.data;
  return ownerAction(ctx, trip_key, async () => {
    const invitations = await ctx.rest.listInvites(trip_key);
    const recipients = invitations.map(inviteEmail);
    if (recipients.includes(email.toLowerCase()))
      return fail("An invitation record already exists for this address. No email sent.");
    if (recipients.includes(undefined))
      return fail(
        "An invitation record has an unknown recipient. Check invitations in Wanderlog. No email sent.",
      );
    // A successful POST may leave the invitation list empty. Never repeat the write here.
    try {
      await ctx.rest.inviteEditor(trip_key, email, message ?? "");
      const saved = await ctx.rest.listInvites(trip_key);
      if (saved.some((item) => inviteEmail(item) === email.toLowerCase()))
        return success("Invitation recorded for this recipient. Email delivery is unverified.");
      if (saved.length > invitations.length && saved.some((item) => !inviteEmail(item)))
        return fail(
          "The invitation count increased, but Wanderlog omitted recipient details. Recipient and delivery are unverified. Do not resend. Check with the recipient first.",
        );
    } catch {
      // A transport failure can also occur after the invitation has been submitted.
    }
    return fail(
      "Invitation unverified. Do not resend automatically. Check invitation records, current editors and the recipient's inbox first.",
    );
  });
}
export async function removeCollaborator(
  ctx: AppContext,
  input: Input<typeof removeCollaboratorInputSchema>,
) {
  const parsed = z.object(removeCollaboratorInputSchema).safeParse(input);
  if (!parsed.success) return fail("Confirm the exact editor username before removing access.");
  const { trip_key, username } = parsed.data;
  const name = username.replace(/^@/, "").trim().toLowerCase();
  if (!name || name.startsWith("@")) return fail("Enter an exact, nonempty editor username.");
  return ownerAction(ctx, trip_key, async (t) => {
    const byName = (trip: TripPlan) =>
      trip.editors?.filter(
        (e) => typeof e.username === "string" && e.username.toLowerCase() === name,
      );
    const matches = byName(t);
    const editor = matches?.[0];
    if (
      !editor ||
      matches?.length !== 1 ||
      !Number.isSafeInteger(editor.id) ||
      t.editors?.filter((person) => person.id === editor.id).length !== 1 ||
      editor.id === t.userId
    )
      return fail("Choose one current editor by exact username. The owner cannot be removed.");
    try {
      await ctx.rest.removeCollaborator(trip_key, editor.id);
      const saved = await checkedTrip(ctx, trip_key, true);
      if (
        !Array.isArray(saved.editors) ||
        saved.editors.some((e) => e.id === editor.id) ||
        byName(saved)?.length
      )
        return fail("Removal is unverified. Refresh the editor list before retrying.");
      return success(
        `Removed @${inline(editor.username, 200)} from the editors. Existing share links remain valid.`,
      );
    } finally {
      ctx.tripCache.invalidate(trip_key);
    }
  });
}
export async function getViewLink(ctx: AppContext, input: Input<typeof getViewLinkInputSchema>) {
  const parsed = z.object(getViewLinkInputSchema).safeParse(input);
  if (!parsed.success) return fail("Specify the trip and which information to share.");
  const { trip_key, show_notes = false, show_reservations = false } = parsed.data;
  return ownerAction(ctx, trip_key, async (t) => {
    const key = await ctx.rest.createViewKey(trip_key, show_notes, show_reservations);
    if (key === t.editKey || key === t.suggestKey || key === t.key)
      return fail("Could not verify a view-only link.");
    return success(
      `${ctx.config.baseUrl}/view/${key}\nAnyone with this link can view the trip. Notes ${show_notes ? "shown" : "hidden"}, reservations ${show_reservations ? "shown" : "hidden"}. Other permissions are unchanged.`,
    );
  });
}

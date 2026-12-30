import {
  exportItinerary,
  exportItineraryInputSchema,
  exportItineraryDescription,
} from "./tools/export-itinerary.js";
// Adapted from ajivatthamaka/wanderlog-mcp commit ee69ae2 (MIT)
// Adapted from lgf2111/wanderlog-mcp commit f8f23d3 (MIT).
// Adapted from lgf2111/wanderlog-mcp commit 796ee53 (MIT).
// Booking editor registration adapted from ajivatthamaka/wanderlog-mcp commit ee69ae2 (MIT).
import {
  copyBetweenTrips,
  copyBetweenTripsDescription,
  copyBetweenTripsInputSchema,
} from "./tools/copy-between-trips.js";
import { diffBackup, diffBackupDescription, diffBackupInputSchema } from "./tools/diff-backup.js";
import {
  listOperations,
  listOperationsDescription,
  listOperationsInputSchema,
} from "./tools/operations.js";
import {
  undoOperation,
  undoOperationDescription,
  undoOperationInputSchema,
} from "./tools/operations.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  removeBooking,
  removeBookingInputSchema,
  removeBookingDescription,
} from "./tools/remove-booking.js";
import { copyTrip, copyTripInputSchema, copyTripDescription } from "./tools/copy-trip.js";
import {
  copyBlock,
  copyBlockInputSchema,
  copyBlockDescription,
  copyDay,
  copyDayInputSchema,
  copyDayDescription,
} from "./tools/copy-itinerary.js";
import type { ToolResult } from "./types.js";
import {
  listCollaborators,
  listCollaboratorsInputSchema,
  listCollaboratorsDescription,
  inviteCollaborator,
  inviteCollaboratorInputSchema,
  inviteCollaboratorDescription,
  removeCollaborator,
  removeCollaboratorInputSchema,
  removeCollaboratorDescription,
  getViewLink,
  getViewLinkInputSchema,
  getViewLinkDescription,
} from "./tools/collaboration.js";
import {
  listTripMedia,
  listTripMediaInputSchema,
  listTripMediaDescription,
  updateTripMedia,
  updateTripMediaInputSchema,
  updateTripMediaDescription,
} from "./tools/trip-media.js";
import type { AppContext } from "./context.js";
import {
  setSectionStyle,
  setSectionStyleDescription,
  setSectionStyleInputSchema,
} from "./tools/set-section-style.js";
import {
  addPayment,
  addPaymentDescription,
  addPaymentInputSchema,
  removePayment,
  removePaymentDescription,
  removePaymentInputSchema,
  setSimplifyDebt,
  setSimplifyDebtDescription,
  setSimplifyDebtInputSchema,
} from "./tools/payments.js";
import { VERSION } from "./version.js";
import {
  setTravelMode,
  setTravelModeDescription,
  setTravelModeInputSchema,
} from "./tools/set-travel-mode.js";
import {
  editChecklistItem,
  editChecklistItemInputSchema,
  editChecklistItemDescription,
  removeChecklistItem,
  removeChecklistItemDescription,
  removeChecklistItemInputSchema,
  reorderChecklistItems,
  reorderChecklistItemsDescription,
  reorderChecklistItemsInputSchema,
} from "./tools/checklist-items.js";
import {
  listMembers,
  listMembersDescription,
  listMembersInputSchema,
} from "./tools/list-members.js";
import {
  addChecklist,
  addChecklistDescription,
  addChecklistInputSchema,
} from "./tools/add-checklist.js";
import {
  addChecklistItem,
  addChecklistItemDescription,
  addChecklistItemInputSchema,
} from "./tools/add-checklist-item.js";
import { setBudget, setBudgetDescription, setBudgetInputSchema } from "./tools/set-budget.js";
import {
  budgetSummary,
  budgetSummaryDescription,
  budgetSummaryInputSchema,
} from "./tools/budget-summary.js";
import { addExpense, addExpenseDescription, addExpenseInputSchema } from "./tools/add-expense.js";
import {
  annotatePlace,
  batchAnnotatePlaces,
  batchAnnotatePlacesInputSchema,
  annotatePlaceDescription,
  annotatePlaceInputSchema,
} from "./tools/annotate-place.js";
import { addHotel, addHotelDescription, addHotelInputSchema } from "./tools/add-hotel.js";
import {
  updateHotel,
  updateHotelDescription,
  updateHotelInputSchema,
} from "./tools/update-hotel.js";
import { addNote, addNoteDescription, addNoteInputSchema } from "./tools/add-note.js";
import { batchAddPlaces, batchAddPlacesInputSchema } from "./tools/batch-add-places.js";
import { shiftTripDates, shiftTripDatesInputSchema } from "./tools/shift-trip-dates.js";
import { addPlace, addPlaceDescription, addPlaceInputSchema } from "./tools/add-place.js";
import {
  checkConflicts,
  checkConflictsDescription,
  checkConflictsInputSchema,
} from "./tools/check-conflicts.js";
import { createTrip, createTripDescription, createTripInputSchema } from "./tools/create-trip.js";
import {
  getTravelTimes,
  getTravelTimesDescription,
  getTravelTimesInputSchema,
} from "./tools/get-travel-times.js";
import { getTrip, getTripDescription, getTripInputSchema } from "./tools/get-trip.js";
import { getTripUrl, getTripUrlDescription, getTripUrlInputSchema } from "./tools/get-trip-url.js";
import {
  getTripForwardingEmail,
  getTripForwardingEmailDescription,
  getTripForwardingEmailInputSchema,
} from "./tools/get-trip-forwarding-email.js";
import { listTrips, listTripsDescription, listTripsInputSchema } from "./tools/list-trips.js";
import {
  removePlace,
  removePlaceDescription,
  removePlaceInputSchema,
} from "./tools/remove-place.js";
import { moveBlock, moveBlockDescription, moveBlockInputSchema } from "./tools/move-block.js";
import {
  searchPlaces,
  searchPlacesDescription,
  searchPlacesInputSchema,
} from "./tools/search-places.js";
import {
  searchHotels,
  searchHotelsDescription,
  searchHotelsInputSchema,
} from "./tools/search-hotels.js";
import {
  updateTripDates,
  updateTripDatesDescription,
  updateTripDatesInputSchema,
} from "./tools/update-trip-dates.js";
import { renameTrip, renameTripDescription, renameTripInputSchema } from "./tools/rename-trip.js";
import { renameDay, renameDayDescription, renameDayInputSchema } from "./tools/rename-day.js";
import { editNote, editNoteDescription, editNoteInputSchema } from "./tools/edit-note.js";
import {
  setChecklistItem,
  setChecklistItemDescription,
  setChecklistItemInputSchema,
} from "./tools/set-checklist-item.js";
import {
  removeChecklist,
  removeChecklistDescription,
  removeChecklistInputSchema,
} from "./tools/remove-checklist.js";
import { removeNote, removeNoteDescription, removeNoteInputSchema } from "./tools/remove-note.js";
import {
  listExpenses,
  listExpensesDescription,
  listExpensesInputSchema,
} from "./tools/list-expenses.js";
import {
  removeExpense,
  removeExpenseDescription,
  removeExpenseInputSchema,
} from "./tools/remove-expense.js";
import {
  editExpense,
  editExpenseDescription,
  editExpenseInputSchema,
} from "./tools/edit-expense.js";
import {
  searchGuides,
  searchGuidesDescription,
  searchGuidesInputSchema,
} from "./tools/search-guides.js";
import { getGuide, getGuideDescription, getGuideInputSchema } from "./tools/get-guide.js";
import {
  listJournal,
  listJournalDescription,
  listJournalInputSchema,
} from "./tools/list-journal.js";
import { addJournal, addJournalDescription, addJournalInputSchema } from "./tools/add-journal.js";
import {
  editJournal,
  editJournalDescription,
  editJournalInputSchema,
} from "./tools/edit-journal.js";
import {
  removeJournal,
  removeJournalDescription,
  removeJournalInputSchema,
} from "./tools/remove-journal.js";
import { addSection, addSectionDescription, addSectionInputSchema } from "./tools/add-section.js";
import {
  updateSection,
  updateSectionDescription,
  updateSectionInputSchema,
} from "./tools/update-section.js";
import {
  deleteSection,
  deleteSectionDescription,
  deleteSectionInputSchema,
} from "./tools/delete-section.js";
import { movePlace, movePlaceDescription, movePlaceInputSchema } from "./tools/move-place.js";
import {
  listSections,
  listSectionsDescription,
  listSectionsInputSchema,
} from "./tools/list-sections.js";
import { sortDay, sortDayDescription, sortDayInputSchema } from "./tools/sort-day.js";
import {
  reorderPlaces,
  reorderPlacesDescription,
  reorderPlacesInputSchema,
} from "./tools/reorder-places.js";
import {
  reorderSections,
  reorderSectionsDescription,
  reorderSectionsInputSchema,
} from "./tools/reorder-sections.js";
import { addTransit, addTransitDescription, addTransitInputSchema } from "./tools/add-transit.js";
import {
  updateTransit,
  updateTransitDescription,
  updateTransitInputSchema,
  updateCarRental,
  updateCarRentalDescription,
  updateCarRentalInputSchema,
} from "./tools/update-transit.js";
import {
  addCarRental,
  addCarRentalDescription,
  addCarRentalInputSchema,
} from "./tools/add-car-rental.js";
import {
  addFlight,
  addFlightDescription,
  addFlightInputSchema,
  editFlight,
  editFlightDescription,
  editFlightInputSchema,
  getBlockJson,
  getBlockJsonDescription,
  getBlockJsonInputSchema,
} from "./tools/flights.js";

import {
  backupTrip,
  backupTripDescription,
  backupTripInputSchema,
  restoreTrip,
  restoreTripDescription,
  restoreTripInputSchema,
} from "./tools/trip-backup.js";

const AUTH_ERROR_RESPONSE = {
  content: [
    {
      type: "text" as const,
      text: "Authentication required. Update WANDERLOG_COOKIE with a valid connect.sid cookie from wanderlog.com and restart the server.",
    },
  ],
  isError: true,
};

type ToolHandler = (args: Record<string, unknown>) => Promise<ToolResult>;

const lazyAuthAttempts = new WeakMap<AppContext, Promise<boolean>>();

async function ensureAuthenticated(ctx: AppContext): Promise<boolean> {
  if (ctx.authenticated) return true;

  let attempt = lazyAuthAttempts.get(ctx);
  if (!attempt) {
    attempt = ctx.rest
      .getUser()
      .then((user) => {
        ctx.userId = user.id;
        ctx.authenticated = true;
        return true;
      })
      .catch(() => false);
    lazyAuthAttempts.set(ctx, attempt);
  }

  return attempt;
}

export function requireAuth(ctx: AppContext, handler: ToolHandler) {
  return async (args: Record<string, unknown>) => {
    if (!(await ensureAuthenticated(ctx))) return AUTH_ERROR_RESPONSE;
    return handler(args);
  };
}

const SERVER_INSTRUCTIONS = `
You are connected to Wanderdog, an MCP server for building Wanderlog trip itineraries.

When a user asks you to create an itinerary or plan a trip, build it in full — not just a list
of places. A complete itinerary uses these building blocks:

  1. wanderlog_add_place — 3-5 places per day (attractions, restaurants, activities).
     ALWAYS use the "note" parameter to attach practical context directly to the place: how to
     get there, what to order, booking tips, opening hours. ALWAYS use "start_time" and
     "end_time" to schedule each place (e.g. start_time: "09:00", end_time: "10:30").
     This is one tool call instead of two — faster and the note lives on the place itself.
     If the trip has custom lists (e.g. "Museums", "Food & Drink"; see wanderlog_list_sections), put
     unscheduled places in the list that fits via the "section" parameter rather than the
     default "Places to visit".
  2. wanderlog_add_note — use ONLY for freestanding commentary between places: neighborhood
     context, multi-stop transit directions, or day-level tips not about a specific place.
     Do NOT use add_note for per-place context — use the "note" param on add_place instead.
     Notes append to the end of the day; pass "after"/"before" (a place, or "note: <text>")
     or "position" to put one between existing stops. Use wanderlog_move_block with target_day to move a standalone note between days.
  3. wanderlog_add_hotel — one hotel block covering the full stay. When the user wants to
     compare hotels by price or filter by amenities/rating, call wanderlog_search_hotels
     FIRST — it returns ranked offers across airbnb/expedia/google/kayak with per-vendor
     deal comparison and a faceted available_filters block — then pass the chosen hotel
     name to wanderlog_add_hotel.
  4. wanderlog_add_checklist — at least one pre-trip checklist (visa, currency, offline maps,
     return ticket, travel insurance) and per-day checklists for days that need advance prep
  5. wanderlog_add_expense — add estimated costs for meals, entrance fees, transport passes.
     Link each expense to its place for budget tracking.
  6. wanderlog_annotate_place — update place notes, times or duration_minutes.
     Use wanderlog_batch_annotate_places for multiple visits, with preview: true to review first.
     Use append_note to add to a note someone already wrote instead of rewriting it.
  7. wanderlog_search_guides + wanderlog_get_guide — when the user wants inspiration ("give
     me an itinerary I can copy", "what guides exist for Vietnam"), call search_guides FIRST
     to list curated user-written guides for the destination, then get_guide with the chosen
     guide_key to read the full content. Use this for OTHER people's published guides; for
     your own trips use wanderlog_get_trip.
  8. wanderlog_add_transit — ferry / bus / train legs between places (carrier, from/to, dates,
     times). wanderlog_add_car_rental — a rental car with pick-up and drop-off locations/times.
  9. wanderlog_add_flight — one flight leg per call (code, airline, IATA airports, times) to
     the Flights section; wanderlog_edit_flight changes flight details in place.
  10. wanderlog_list_sections shows a trip's lists, days and item counts.
     wanderlog_move_place moves existing places between lists and days without losing
     metadata (pass place_refs to move many at once, atomically). wanderlog_reorder_places
     changes a place's position within one container; wanderlog_reorder_sections changes the
     order of custom lists. wanderlog_sort_day sorts timed places by local start time.
     Never guess when a place or section reference is ambiguous —
     refine it with an ordinal, "on day N" or "in <list>" first.

Example add_place call with all features:
  wanderlog_add_place(trip_key, place: "Sensō-ji", day: "day 1",
    note: "Arrive before 9am to avoid crowds. Free entry. The Nakamise shopping street
    leading to the temple is great for souvenirs and snacks.",
    start_time: "08:30", end_time: "10:00")

Places without notes and times are just pins on a map. Rich places make an itinerary useful.

SHARING AND MEDIA:
  For viewing, use wanderlog_get_view_link and only include notes or reservations the user requested.
  Never give an edit link to a viewer. Check wanderlog_list_collaborators for editor usernames.
  Confirm the exact recipient before sending an invitation or removing an editor.
  Use wanderlog_list_trip_media before updating any photo or attachment.

COPYING AND REMOVING:
  Use wanderlog_copy_block for a place or note and wanderlog_copy_day for all stops on a day.
  wanderlog_copy_trip makes a separate trip, which can include booking and expense data.
  wanderlog_remove_booking only removes a record from the itinerary. Provider bookings stay active.

JOURNALING (a trip's travelogue of places the user actually visited):
  wanderlog_list_journal / add_journal / edit_journal / remove_journal manage the journal.
  A journal stop is a place + date/time + a text entry (the user's notes about visiting it).
  - wanderlog_add_journal first REUSES a place already in the trip (an itinerary place or an
    existing journal stop) and dates the new stop to the day that place is scheduled on.
  - If the place is NOT in the trip yet, add_journal does NOT add it silently — it returns a
    prompt. ASK the user whether to add it to their itinerary first (wanderlog_add_place, on the
    right day) or to journal it as a new place with allow_new_place: true. Don't pass
    allow_new_place on the user's behalf without asking.
  - Select a stop to edit/remove by a substring of its title (matching ignores case and accents).
    wanderlog_edit_journal can also set the trip-level journal summary via new_summary.
`.trim();

import {
  applyItineraryOptimization,
  applyOptimizationDescription,
  applyOptimizationInputSchema,
} from "./tools/optimization-apply.js";
import {
  optimizeItinerary,
  optimizeItineraryDescription,
  optimizeItineraryInputSchema,
} from "./tools/optimize-itinerary.js";
import { z } from "zod";
import { runWithPreview } from "./tools/preview.js";

function registerMutation(
  server: McpServer,
  ctx: AppContext,
  name: string,
  config: {
    title: string;
    description: string;
    annotations?: Record<string, boolean>;
    inputSchema: z.ZodRawShape | z.ZodObject;
  },
  handler: ToolHandler,
) {
  const shape =
    config.inputSchema instanceof z.ZodObject ? config.inputSchema.shape : config.inputSchema;
  const inputSchema = z.strictObject({
    ...shape,
    preview: z
      .boolean()
      .optional()
      .describe("Set true to review changes without writing. Omit for immediate execution."),
    preview_token: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional()
      .describe(
        "After approval, repeat the same arguments with this token and preview false to reject stale changes.",
      ),
  });
  server.registerTool(
    name,
    { ...config, inputSchema },
    requireAuth(ctx, async (args) => {
      const { preview, preview_token, ...input } = args;
      if (preview === undefined && preview_token === undefined) return handler(input);
      return runWithPreview(ctx, name, args, () => handler(input));
    }),
  );
}

export function buildServer(ctx: AppContext): McpServer {
  const server = new McpServer(
    { name: "wanderlog-mcp", version: VERSION },
    { instructions: SERVER_INSTRUCTIONS },
  );

  if (ctx.config?.enableOptimization) {
    server.registerTool(
      "wanderlog_optimize_itinerary",
      {
        title: "Propose an optimized itinerary",
        description: optimizeItineraryDescription,
        inputSchema: optimizeItineraryInputSchema,
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      },
      requireAuth(ctx, async (args) =>
        optimizeItinerary(ctx, args as Parameters<typeof optimizeItinerary>[1]),
      ),
    );
    server.registerTool(
      "wanderlog_apply_itinerary_optimization",
      {
        title: "Apply an approved itinerary proposal",
        description: applyOptimizationDescription,
        inputSchema: applyOptimizationInputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      requireAuth(ctx, async (args) =>
        applyItineraryOptimization(ctx, args as Parameters<typeof applyItineraryOptimization>[1]),
      ),
    );
  }

  server.registerTool(
    "wanderlog_export_itinerary",
    {
      title: "Export an itinerary",
      description: exportItineraryDescription,
      inputSchema: exportItineraryInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    requireAuth(ctx, async (args) =>
      exportItinerary(ctx, args as Parameters<typeof exportItinerary>[1]),
    ),
  );

  server.registerTool(
    "wanderlog_list_trips",
    {
      title: "List Wanderlog trips",
      description: listTripsDescription,
      inputSchema: listTripsInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    requireAuth(ctx, async (args) => listTrips(ctx, args as Parameters<typeof listTrips>[1])),
  );

  server.registerTool(
    "wanderlog_get_trip",
    {
      title: "Get a Wanderlog trip",
      description: getTripDescription,
      inputSchema: getTripInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    requireAuth(ctx, async (args) => getTrip(ctx, args as Parameters<typeof getTrip>[1])),
  );

  server.registerTool(
    "wanderlog_check_conflicts",
    {
      title: "Check itinerary scheduling conflicts",
      description: checkConflictsDescription,
      inputSchema: checkConflictsInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    requireAuth(ctx, async (args) =>
      checkConflicts(ctx, args as Parameters<typeof checkConflicts>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_set_travel_mode",
    {
      title: "Set the travel mode to a stop",
      description: setTravelModeDescription,
      inputSchema: setTravelModeInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    requireAuth(ctx, async (args) =>
      setTravelMode(ctx, args as Parameters<typeof setTravelMode>[1]),
    ),
  );

  server.registerTool(
    "wanderlog_get_travel_times",
    {
      title: "Get itinerary travel times and distances",
      description: getTravelTimesDescription,
      inputSchema: getTravelTimesInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    requireAuth(ctx, async (args) =>
      getTravelTimes(ctx, args as Parameters<typeof getTravelTimes>[1]),
    ),
  );

  server.registerTool(
    "wanderlog_list_collaborators",
    {
      title: "List editors and pending invitations",
      description: listCollaboratorsDescription,
      inputSchema: listCollaboratorsInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    requireAuth(ctx, async (args) =>
      listCollaborators(ctx, args as Parameters<typeof listCollaborators>[1]),
    ),
  );

  server.registerTool(
    "wanderlog_invite_collaborator",
    {
      title: "Invite one trip editor",
      description: inviteCollaboratorDescription,
      inputSchema: z.strictObject(inviteCollaboratorInputSchema),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    requireAuth(ctx, async (args) =>
      inviteCollaborator(ctx, args as Parameters<typeof inviteCollaborator>[1]),
    ),
  );

  server.registerTool(
    "wanderlog_remove_collaborator",
    {
      title: "Remove a trip editor",
      description: removeCollaboratorDescription,
      inputSchema: z.strictObject(removeCollaboratorInputSchema),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    requireAuth(ctx, async (args) =>
      removeCollaborator(ctx, args as Parameters<typeof removeCollaborator>[1]),
    ),
  );

  server.registerTool(
    "wanderlog_get_view_link",
    {
      title: "Choose view link permissions",
      description: getViewLinkDescription,
      inputSchema: z.strictObject(getViewLinkInputSchema),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    requireAuth(ctx, async (args) => getViewLink(ctx, args as Parameters<typeof getViewLink>[1])),
  );

  server.registerTool(
    "wanderlog_list_trip_media",
    {
      title: "List itinerary photos and attachments",
      description: listTripMediaDescription,
      inputSchema: listTripMediaInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    requireAuth(ctx, async (args) =>
      listTripMedia(ctx, args as Parameters<typeof listTripMedia>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_update_trip_media",
    {
      title: "Manage itinerary photos and attachments",
      description: updateTripMediaDescription,
      inputSchema: updateTripMediaInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    requireAuth(ctx, async (args) =>
      updateTripMedia(ctx, args as Parameters<typeof updateTripMedia>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_remove_booking",
    {
      title: "Remove an itinerary booking",
      description: removeBookingDescription,
      inputSchema: removeBookingInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    requireAuth(ctx, async (args) =>
      removeBooking(ctx, args as Parameters<typeof removeBooking>[1]),
    ),
  );

  server.registerTool(
    "wanderlog_copy_trip",
    {
      title: "Duplicate a Wanderlog trip",
      description: copyTripDescription,
      inputSchema: z.strictObject(copyTripInputSchema),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    requireAuth(ctx, async (args) => copyTrip(ctx, args as Parameters<typeof copyTrip>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_copy_block",
    {
      title: "Copy a place or note",
      description: copyBlockDescription,
      inputSchema: copyBlockInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    requireAuth(ctx, async (args) => copyBlock(ctx, args as Parameters<typeof copyBlock>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_copy_day",
    {
      title: "Copy a day’s itinerary",
      description: copyDayDescription,
      inputSchema: copyDayInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    requireAuth(ctx, async (args) => copyDay(ctx, args as Parameters<typeof copyDay>[1])),
  );

  server.registerTool(
    "wanderlog_copy_between_trips",
    {
      title: "Copy places and lists between trips",
      description: copyBetweenTripsDescription,
      inputSchema: copyBetweenTripsInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    requireAuth(ctx, async (args) =>
      copyBetweenTrips(ctx, args as Parameters<typeof copyBetweenTrips>[1]),
    ),
  );

  server.registerTool(
    "wanderlog_diff_backup",
    {
      title: "Compare itinerary backups",
      description: diffBackupDescription,
      inputSchema: z.strictObject(diffBackupInputSchema),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    requireAuth(ctx, async (args) => diffBackup(ctx, args as Parameters<typeof diffBackup>[1])),
  );

  server.registerTool(
    "wanderlog_list_operations",
    {
      title: "List recent trip edits",
      description: listOperationsDescription,
      inputSchema: listOperationsInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    requireAuth(ctx, async (args) =>
      listOperations(ctx, args as Parameters<typeof listOperations>[1]),
    ),
  );

  server.registerTool(
    "wanderlog_undo_operation",
    {
      title: "Undo a recent trip edit",
      description: undoOperationDescription,
      inputSchema: undoOperationInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    requireAuth(ctx, async (args) =>
      undoOperation(ctx, args as Parameters<typeof undoOperation>[1]),
    ),
  );

  server.registerTool(
    "wanderlog_backup_trip",
    {
      title: "Back up a Wanderlog itinerary",
      description: backupTripDescription,
      inputSchema: z.strictObject(backupTripInputSchema),
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) => backupTrip(ctx, args as Parameters<typeof backupTrip>[1])),
  );

  server.registerTool(
    "wanderlog_restore_trip",
    {
      title: "Restore a Wanderlog itinerary",
      description: restoreTripDescription,
      inputSchema: z.strictObject(restoreTripInputSchema),
      annotations: { destructiveHint: true },
    },
    requireAuth(ctx, async (args) => restoreTrip(ctx, args as Parameters<typeof restoreTrip>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_set_section_style",
    {
      title: "Set section markers",
      description: setSectionStyleDescription,
      inputSchema: setSectionStyleInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    requireAuth(ctx, async (args) =>
      setSectionStyle(ctx, args as Parameters<typeof setSectionStyle>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_add_payment",
    {
      title: "Record a repayment",
      description: addPaymentDescription,
      inputSchema: addPaymentInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    requireAuth(ctx, async (args) => addPayment(ctx, args as Parameters<typeof addPayment>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_remove_payment",
    {
      title: "Remove a repayment",
      description: removePaymentDescription,
      inputSchema: removePaymentInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    requireAuth(ctx, async (args) =>
      removePayment(ctx, args as Parameters<typeof removePayment>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_set_simplify_debt",
    {
      title: "Set debt simplification",
      description: setSimplifyDebtDescription,
      inputSchema: setSimplifyDebtInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    requireAuth(ctx, async (args) =>
      setSimplifyDebt(ctx, args as Parameters<typeof setSimplifyDebt>[1]),
    ),
  );

  server.registerTool(
    "wanderlog_list_members",
    {
      title: "List registered trip members",
      description: listMembersDescription,
      inputSchema: listMembersInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    requireAuth(ctx, async (args) => listMembers(ctx, args as Parameters<typeof listMembers>[1])),
  );

  server.registerTool(
    "wanderlog_list_sections",
    {
      title: "List a trip's lists, days and sections",
      description: listSectionsDescription,
      inputSchema: listSectionsInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    requireAuth(ctx, async (args) => listSections(ctx, args as Parameters<typeof listSections>[1])),
  );

  server.registerTool(
    "wanderlog_get_trip_url",
    {
      title: "Get the wanderlog.com URL for a trip",
      description: getTripUrlDescription,
      inputSchema: getTripUrlInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    requireAuth(ctx, async (args) => getTripUrl(ctx, args as Parameters<typeof getTripUrl>[1])),
  );

  server.registerTool(
    "wanderlog_get_trip_forwarding_email",
    {
      title: "Get a trip's email-import address",
      description: getTripForwardingEmailDescription,
      inputSchema: getTripForwardingEmailInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    requireAuth(ctx, async (args) =>
      getTripForwardingEmail(ctx, args as Parameters<typeof getTripForwardingEmail>[1]),
    ),
  );

  server.registerTool(
    "wanderlog_search_places",
    {
      title: "Search places near a Wanderlog trip",
      description: searchPlacesDescription,
      inputSchema: searchPlacesInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    requireAuth(ctx, async (args) => searchPlaces(ctx, args as Parameters<typeof searchPlaces>[1])),
  );

  server.registerTool(
    "wanderlog_search_guides",
    {
      title: "Search Wanderlog travel guides",
      description: searchGuidesDescription,
      inputSchema: searchGuidesInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    requireAuth(ctx, async (args) => searchGuides(ctx, args as Parameters<typeof searchGuides>[1])),
  );

  server.registerTool(
    "wanderlog_get_guide",
    {
      title: "Read a Wanderlog travel guide",
      description: getGuideDescription,
      inputSchema: getGuideInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    requireAuth(ctx, async (args) => getGuide(ctx, args as Parameters<typeof getGuide>[1])),
  );

  server.registerTool(
    "wanderlog_search_hotels",
    {
      title: "Search hotels for a destination",
      description: searchHotelsDescription,
      inputSchema: z.strictObject(searchHotelsInputSchema),
      // Supplying currency can update the Wanderlog session preference.
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    requireAuth(ctx, async (args) => searchHotels(ctx, args as Parameters<typeof searchHotels>[1])),
  );

  server.registerTool(
    "wanderlog_create_trip",
    {
      title: "Create a Wanderlog trip",
      description: createTripDescription,
      inputSchema: z.strictObject(createTripInputSchema),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) => createTrip(ctx, args as Parameters<typeof createTrip>[1])),
  );

  server.registerTool(
    "wanderlog_batch_add_places",
    {
      title: "Add multiple places",
      description:
        "Append places in input order to days or Places to visit in one write. Ambiguous matches reject the entire batch. Preview by default, set preview to false to apply.",
      inputSchema: batchAddPlacesInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) =>
      batchAddPlaces(ctx, args as Parameters<typeof batchAddPlaces>[1]),
    ),
  );

  server.registerTool(
    "wanderlog_shift_trip_dates",
    {
      title: "Shift a trip by calendar days",
      description:
        "Move all itinerary days and dated hotel, flight, transit and rental car records together. Changes Wanderlog only. Actual reservations are unchanged. Preview by default, set preview to false to apply.",
      inputSchema: shiftTripDatesInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    requireAuth(ctx, async (args) =>
      shiftTripDates(ctx, args as Parameters<typeof shiftTripDates>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_add_place",
    {
      title: "Add a place to a Wanderlog trip",
      description: addPlaceDescription,
      inputSchema: addPlaceInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) => addPlace(ctx, args as Parameters<typeof addPlace>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_add_hotel",
    {
      title: "Add a hotel booking to a Wanderlog trip",
      description: addHotelDescription,
      inputSchema: addHotelInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) => addHotel(ctx, args as Parameters<typeof addHotel>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_update_hotel",
    {
      title: "Update a hotel booking in a Wanderlog trip",
      description: updateHotelDescription,
      inputSchema: updateHotelInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) => updateHotel(ctx, args as Parameters<typeof updateHotel>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_add_note",
    {
      title: "Add a note to a Wanderlog trip",
      description: addNoteDescription,
      inputSchema: addNoteInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) => addNote(ctx, args as Parameters<typeof addNote>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_add_checklist",
    {
      title: "Add a checklist to a Wanderlog trip",
      description: addChecklistDescription,
      inputSchema: addChecklistInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) => addChecklist(ctx, args as Parameters<typeof addChecklist>[1])),
  );

  server.registerTool(
    "wanderlog_batch_annotate_places",
    {
      title: "Preview or update multiple place visits",
      description:
        "Set times, durations and notes on 1–50 distinct existing visits in one write. Uses annotate_place references and timing rules. Set preview: true to review without writing. Invalid or ambiguous edits prevent the entire submission.",
      inputSchema: batchAnnotatePlacesInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) =>
      batchAnnotatePlaces(ctx, args as Parameters<typeof batchAnnotatePlaces>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_annotate_place",
    {
      title: "Update a place with notes, times, or both",
      description: annotatePlaceDescription,
      inputSchema: annotatePlaceInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) =>
      annotatePlace(ctx, args as Parameters<typeof annotatePlace>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_set_budget",
    {
      title: "Set the trip budget limit",
      description: setBudgetDescription,
      inputSchema: setBudgetInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) => setBudget(ctx, args as Parameters<typeof setBudget>[1])),
  );

  server.registerTool(
    "wanderlog_get_budget_summary",
    {
      title: "Summarize trip spending by currency",
      description: budgetSummaryDescription,
      inputSchema: budgetSummaryInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    requireAuth(ctx, async (args) =>
      budgetSummary(ctx, args as Parameters<typeof budgetSummary>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_add_expense",
    {
      title: "Add a budget expense to a Wanderlog trip",
      description: addExpenseDescription,
      inputSchema: addExpenseInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) => addExpense(ctx, args as Parameters<typeof addExpense>[1])),
  );

  server.registerTool(
    "wanderlog_list_expenses",
    {
      title: "List budget expenses on a Wanderlog trip",
      description: listExpensesDescription,
      inputSchema: listExpensesInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    requireAuth(ctx, async (args) => listExpenses(ctx, args as Parameters<typeof listExpenses>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_remove_expense",
    {
      title: "Remove a budget expense from a Wanderlog trip",
      description: removeExpenseDescription,
      inputSchema: removeExpenseInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) =>
      removeExpense(ctx, args as Parameters<typeof removeExpense>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_edit_expense",
    {
      title: "Edit a budget expense on a Wanderlog trip",
      description: editExpenseDescription,
      inputSchema: editExpenseInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) => editExpense(ctx, args as Parameters<typeof editExpense>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_remove_place",
    {
      title: "Remove a place from a Wanderlog trip",
      description: removePlaceDescription,
      inputSchema: removePlaceInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) => removePlace(ctx, args as Parameters<typeof removePlace>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_move_block",
    {
      title: "Reorder a block or move a note between days",
      description: moveBlockDescription,
      inputSchema: moveBlockInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) => moveBlock(ctx, args as Parameters<typeof moveBlock>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_edit_note",
    {
      title: "Edit note content in a Wanderlog trip",
      description: editNoteDescription,
      inputSchema: editNoteInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) => editNote(ctx, args as Parameters<typeof editNote>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_set_checklist_item",
    {
      title: "Tick or untick a checklist item in a Wanderlog trip",
      description: setChecklistItemDescription,
      inputSchema: setChecklistItemInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) =>
      setChecklistItem(ctx, args as Parameters<typeof setChecklistItem>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_add_checklist_item",
    {
      title: "Add items to an existing checklist in a Wanderlog trip",
      description: addChecklistItemDescription,
      inputSchema: addChecklistItemInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) =>
      addChecklistItem(ctx, args as Parameters<typeof addChecklistItem>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_edit_checklist_item",
    {
      title: "Replace checklist item text",
      description: editChecklistItemDescription,
      inputSchema: editChecklistItemInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    requireAuth(ctx, async (args) =>
      editChecklistItem(ctx, args as Parameters<typeof editChecklistItem>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_remove_checklist_item",
    {
      title: "Remove one checklist item",
      description: removeChecklistItemDescription,
      inputSchema: removeChecklistItemInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    requireAuth(ctx, async (args) =>
      removeChecklistItem(ctx, args as Parameters<typeof removeChecklistItem>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_reorder_checklist_items",
    {
      title: "Move an item within a checklist",
      description: reorderChecklistItemsDescription,
      inputSchema: reorderChecklistItemsInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    requireAuth(ctx, async (args) =>
      reorderChecklistItems(ctx, args as Parameters<typeof reorderChecklistItems>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_remove_checklist",
    {
      title: "Remove an entire checklist from a Wanderlog trip",
      description: removeChecklistDescription,
      inputSchema: removeChecklistInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) =>
      removeChecklist(ctx, args as Parameters<typeof removeChecklist>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_remove_note",
    {
      title: "Remove a note from a Wanderlog trip",
      description: removeNoteDescription,
      inputSchema: removeNoteInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) => removeNote(ctx, args as Parameters<typeof removeNote>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_update_trip_dates",
    {
      title: "Update a Wanderlog trip's date range",
      description: updateTripDatesDescription,
      inputSchema: updateTripDatesInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) =>
      updateTripDates(ctx, args as Parameters<typeof updateTripDates>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_rename_trip",
    {
      title: "Rename a Wanderlog trip",
      description: renameTripDescription,
      inputSchema: renameTripInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) => renameTrip(ctx, args as Parameters<typeof renameTrip>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_rename_day",
    {
      title: "Rename a day heading in a Wanderlog trip",
      description: renameDayDescription,
      inputSchema: renameDayInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) => renameDay(ctx, args as Parameters<typeof renameDay>[1])),
  );

  server.registerTool(
    "wanderlog_list_journal",
    {
      title: "List journal stops in a Wanderlog trip",
      description: listJournalDescription,
      inputSchema: listJournalInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    requireAuth(ctx, async (args) => listJournal(ctx, args as Parameters<typeof listJournal>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_add_journal",
    {
      title: "Add a journal stop to a Wanderlog trip",
      description: addJournalDescription,
      inputSchema: addJournalInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) => addJournal(ctx, args as Parameters<typeof addJournal>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_edit_journal",
    {
      title: "Edit a journal stop or summary in a Wanderlog trip",
      description: editJournalDescription,
      inputSchema: editJournalInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) => editJournal(ctx, args as Parameters<typeof editJournal>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_remove_journal",
    {
      title: "Remove a journal stop from a Wanderlog trip",
      description: removeJournalDescription,
      inputSchema: removeJournalInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) =>
      removeJournal(ctx, args as Parameters<typeof removeJournal>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_add_section",
    {
      title: "Add a custom section to a Wanderlog trip",
      description: addSectionDescription,
      inputSchema: addSectionInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    requireAuth(ctx, async (args) => addSection(ctx, args as Parameters<typeof addSection>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_update_section",
    {
      title: "Rename a custom section in a Wanderlog trip",
      description: updateSectionDescription,
      inputSchema: updateSectionInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    requireAuth(ctx, async (args) =>
      updateSection(ctx, args as Parameters<typeof updateSection>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_delete_section",
    {
      title: "Delete a custom section from a Wanderlog trip",
      description: deleteSectionDescription,
      inputSchema: deleteSectionInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    requireAuth(ctx, async (args) =>
      deleteSection(ctx, args as Parameters<typeof deleteSection>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_move_place",
    {
      title: "Move a place to another list or day",
      description: movePlaceDescription,
      inputSchema: movePlaceInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    requireAuth(ctx, async (args) => movePlace(ctx, args as Parameters<typeof movePlace>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_reorder_places",
    {
      title: "Reorder places within a list or day",
      description: reorderPlacesDescription,
      inputSchema: reorderPlacesInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    requireAuth(ctx, async (args) =>
      reorderPlaces(ctx, args as Parameters<typeof reorderPlaces>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_sort_day",
    {
      title: "Sort a day by start time",
      description: sortDayDescription,
      inputSchema: sortDayInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    requireAuth(ctx, async (args) => sortDay(ctx, args as Parameters<typeof sortDay>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_reorder_sections",
    {
      title: "Reorder custom lists",
      description: reorderSectionsDescription,
      inputSchema: reorderSectionsInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    requireAuth(ctx, async (args) =>
      reorderSections(ctx, args as Parameters<typeof reorderSections>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_add_transit",
    {
      title: "Add a ferry, bus, or train leg",
      description: addTransitDescription,
      inputSchema: addTransitInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) => addTransit(ctx, args as Parameters<typeof addTransit>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_update_transit",
    {
      title: "Update a ferry, bus, or train leg",
      description: updateTransitDescription,
      inputSchema: updateTransitInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) =>
      updateTransit(ctx, args as Parameters<typeof updateTransit>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_add_car_rental",
    {
      title: "Add a rental car",
      description: addCarRentalDescription,
      inputSchema: addCarRentalInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) => addCarRental(ctx, args as Parameters<typeof addCarRental>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_update_car_rental",
    {
      title: "Update a rental car in the itinerary",
      description: updateCarRentalDescription,
      inputSchema: updateCarRentalInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    requireAuth(ctx, async (args) =>
      updateCarRental(ctx, args as Parameters<typeof updateCarRental>[1]),
    ),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_add_flight",
    {
      title: "Add a flight",
      description: addFlightDescription,
      inputSchema: addFlightInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) => addFlight(ctx, args as Parameters<typeof addFlight>[1])),
  );

  server.registerTool(
    "wanderlog_get_block_json",
    {
      title: "Show a block's raw JSON",
      description: getBlockJsonDescription,
      inputSchema: getBlockJsonInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    requireAuth(ctx, async (args) => getBlockJson(ctx, args as Parameters<typeof getBlockJson>[1])),
  );

  registerMutation(
    server,
    ctx,
    "wanderlog_edit_flight",
    {
      title: "Edit an itinerary flight and booking details",
      description: editFlightDescription,
      inputSchema: editFlightInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    requireAuth(ctx, async (args) => editFlight(ctx, args as Parameters<typeof editFlight>[1])),
  );

  return server;
}

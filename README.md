# wanderlog-mcp

This is a community-maintained fork of [shaikhspeare/wanderlog-mcp](https://github.com/shaikhspeare/wanderlog-mcp). It is not affiliated with or endorsed by Wanderlog.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org/)

An MCP server that lets Claude (or any MCP-compatible agent) view and build [Wanderlog](https://wanderlog.com) trip itineraries through conversation.

Instead of clicking through the Wanderlog UI to plan a trip, you just ask:

> _"Create a 14-day Japan Golden Route trip — Tokyo, Hakone, Kyoto, Nara, and Osaka."_

The agent calls the tools, interleaves places and notes for each day, adds hotel blocks, ferries, buses, trains, rental cars, and checklists, and you end up with a fully populated Wanderlog trip in a few minutes.

**See a real example:** [14-day Japan Golden Route](https://wanderlog.com/view/dmvegdhqsa/japan-golden-route--tokyo--hakone--kyoto--nara--osaka) — built entirely by an AI agent using this MCP server.

## Changelog

[v1.0.0](https://github.com/KinJih/wanderlog-mcp/releases/tag/v1.0.0) is the stable release for single-user local stdio. It preserves the 81 default and two optional v0.9.0 tool inputs. See the [release notes](https://github.com/KinJih/wanderlog-mcp/blob/v1.0.0/docs/release-notes-v1.0.0.md) for upgrade and write recovery guidance.

For itinerary optimization and its compatibility limits, see the [v0.9.0 release notes](https://github.com/KinJih/wanderlog-mcp/blob/main/docs/release-notes-v0.9.0.md).

See [CHANGELOG.md](CHANGELOG.md) for version history and [GitHub Releases](https://github.com/KinJih/wanderlog-mcp/releases) for published releases.

## Example Prompts

```
"What trips do I have in Wanderlog?"
```

```
"Create a 7-day itinerary for Lisbon starting June 1 — include restaurants, day trips,
and a hotel near the waterfront."
```

```
"Add a day trip to Sintra on day 3 of my Lisbon trip."
```

```
"I'm spending 5 days in Tokyo — build me a full itinerary with museum visits, ramen spots,
and a ryokan in Shinjuku."
```

```
"Look at my Barcelona trip and add practical notes for getting between each place."
```

```
"Add a pre-trip checklist to my Paris trip — visa, currency, offline maps, travel insurance."
```

```
"Move my Rome trip back by two weeks."
```

```
"Give me the shareable link to my Kyoto itinerary."
```

```
"Remove the Colosseum from day 2 of my Rome trip."
```

## Tools

The opt-in `wanderlog_optimize_itinerary` and `wanderlog_apply_itinerary_optimization` tools propose and apply a reviewed schedule. [Enable itinerary optimization](#itinerary-optimization)

| Tool                                  | What it does                                                                                                    |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `wanderlog_export_itinerary`          | Export a trip or date range as Markdown, CSV, or iCalendar                                                      |
| `wanderlog_list_trips`                | List trips in your account                                                                                      |
| `wanderlog_copy_between_trips`        | Preview or copy places, custom lists and day contents to another trip                                           |
| `wanderlog_diff_backup`               | Compare a saved itinerary with the current trip or a second backup                                              |
| `wanderlog_list_operations`           | Find recent reversible operations for this trip and account                                                     |
| `wanderlog_undo_operation`            | Preview and reverse one recorded operation after making a safety backup                                         |
| `wanderlog_backup_trip`               | Save an account-specific local backup of itinerary sections and blocks                                          |
| `wanderlog_restore_trip`              | Preview changes, then restore the same trip with explicit approval                                              |
| `wanderlog_check_conflicts`           | Check a trip or one day for overlapping visits, invalid times, and booking date conflicts                       |
| `wanderlog_set_travel_mode`           | Save walking, driving or transit for travel to a day stop, or clear the override                                |
| `wanderlog_get_travel_times`          | Get travel times and distances for a day or between two places in a trip                                        |
| `wanderlog_get_trip`                  | View a full itinerary, or filter to a single day                                                                |
| `wanderlog_list_collaborators`        | List current editors and show the owner invitation records                                                      |
| `wanderlog_invite_collaborator`       | Send one approved email invitation for edit access                                                              |
| `wanderlog_remove_collaborator`       | Remove a confirmed editor by exact username                                                                     |
| `wanderlog_get_view_link`             | Create or retrieve a read-only link with control over notes and reservations                                    |
| `wanderlog_list_trip_media`           | List photo counts and attached files by itinerary block                                                         |
| `wanderlog_update_trip_media`         | Reorder or remove media references, or add missing suggested place photos                                       |
| `wanderlog_list_members`              | List registered contributors and editors by display name and username                                           |
| `wanderlog_set_section_style`         | Set a place list or day's marker color and icon                                                                 |
| `wanderlog_add_payment`               | Record a repayment between two registered members                                                               |
| `wanderlog_remove_payment`            | Remove one matching repayment                                                                                   |
| `wanderlog_set_simplify_debt`         | Enable or disable Wanderlog debt simplification                                                                 |
| `wanderlog_list_sections`             | List a trip's lists, days and reservation sections with item counts                                             |
| `wanderlog_get_trip_url`              | Open a trip using an edit, view or suggestion link. Defaults to edit                                            |
| `wanderlog_get_trip_forwarding_email` | Get a trip's `trip+<id>@wanderlog.com` import address                                                           |
| `wanderlog_search_places`             | Find real-world places near a trip's destination                                                                |
| `wanderlog_search_guides`             | List user-written travel guides for a destination, with fallback suggestions when none exist                    |
| `wanderlog_get_guide`                 | Read the full content of a public Wanderlog guide (sections, places, notes)                                     |
| `wanderlog_search_hotels`             | Search Wanderlog's hotel aggregator (airbnb/expedia/google/kayak) with per-vendor deal comparison               |
| `wanderlog_copy_trip`                 | Create a separate Wanderlog trip with an optional new title                                                     |
| `wanderlog_create_trip`               | Create a new trip with destination + date range                                                                 |
| `wanderlog_batch_add_places`          | Preview or append multiple places in input order                                                                |
| `wanderlog_add_place`                 | Add a place to a specific day or general list, appended or placed before/after a block or at a position         |
| `wanderlog_add_note`                  | Add a note (transit tips, booking info, local advice), appended or placed before/after a block or at a position |
| `wanderlog_edit_note`                 | Find-and-replace in notes, place annotations, and checklists. Filter by day, section, checklist, or target.     |
| `wanderlog_remove_note`               | Remove a standalone note block by natural-language reference                                                    |
| `wanderlog_add_hotel`                 | Add a hotel booking with check-in/check-out dates and an optional `confirmation_number`                         |
| `wanderlog_update_hotel`              | Edit dates, confirmation number, or guests by exact hotel name, list index, or `id:<id>`                        |
| `wanderlog_add_transit`               | Add a ferry, bus, or train leg (carrier, from/to, dates/times) to the shared Transit section                    |
| `wanderlog_update_transit`            | Edit a ferry, bus, or train leg by exact station name or route, list index, or `id:<id>`                        |
| `wanderlog_add_car_rental`            | Add a rental car with pick-up/drop-off locations and times                                                      |
| `wanderlog_update_car_rental`         | Edit rental pickup, drop-off or confirmation number in the itinerary                                            |
| `wanderlog_add_flight`                | Add a flight (code, airline, airports, dates/times) to the Flights section                                      |
| `wanderlog_edit_flight`               | Edit a flight’s code, airline, route, times, confirmation, travelers and notes                                  |
| `wanderlog_get_block_json`            | Show every stored field of one block, with internal IDs removed                                                 |
| `wanderlog_add_checklist`             | Add a pre-trip or per-day checklist                                                                             |
| `wanderlog_set_checklist_item`        | Tick or untick a checklist item by its text                                                                     |
| `wanderlog_add_checklist_item`        | Append unchecked items to an existing checklist                                                                 |
| `wanderlog_edit_checklist_item`       | Replace one checklist item’s text while preserving its checked state                                            |
| `wanderlog_remove_checklist_item`     | Delete a single checklist item by exact text, keeping the checklist                                             |
| `wanderlog_reorder_checklist_items`   | Move a single item to a new 1-based position in the same checklist                                              |
| `wanderlog_remove_checklist`          | Delete a whole checklist by exact title or `id:<blockId>`, optionally filtered by day                           |
| `wanderlog_set_budget`                | Set the trip limit in an ISO 4217 currency or store zero to clear it                                            |
| `wanderlog_get_budget_summary`        | Show spending and balances by currency, with optional approximate conversion using Wanderlog rates              |
| `wanderlog_add_expense`               | Log an expense with optional place, payer and even split among trip members                                     |
| `wanderlog_list_expenses`             | List expenses with payers and splits, optionally filtered by description / date / amount / currency             |
| `wanderlog_remove_expense`            | Remove a budget expense by description (with optional date / amount / currency filters)                         |
| `wanderlog_edit_expense`              | Change a budget expense's description, amount, currency, category, date, payer or split                         |
| `wanderlog_annotate_place`            | Update a place’s inline note, start and end times, or visit duration                                            |
| `wanderlog_batch_annotate_places`     | Preview or update notes and times for up to 50 existing place visits in one write                               |
| `wanderlog_remove_booking`            | Remove one hotel, flight, transit or rental car record from an itinerary                                        |
| `wanderlog_copy_block`                | Copy a place or standalone note to a day or list in the same trip                                               |
| `wanderlog_copy_day`                  | Copy a day’s places, notes and checklists to another day without overwriting existing stops                     |
| `wanderlog_remove_place`              | Remove a place by natural-language reference                                                                    |
| `wanderlog_move_block`                | Reorder places, reservations or notes within a section, or move a standalone note across days                   |
| `wanderlog_move_place`                | Move one or many places to another list or itinerary day in one change, preserving metadata                     |
| `wanderlog_sort_day`                  | Sort timed places on one day by local start time, leaving other blocks in place                                 |
| `wanderlog_reorder_places`            | Reorder places within one list or itinerary day using explicit 1-based positions                                |
| `wanderlog_reorder_sections`          | Reorder custom lists using 1-based positions                                                                    |
| `wanderlog_shift_trip_dates`          | Move the itinerary and booking records by a signed number of calendar days                                      |
| `wanderlog_update_trip_dates`         | Change a trip's date range                                                                                      |
| `wanderlog_rename_day`                | Rename a day's heading (e.g. `"Barcelona"` → `"Arrival — Feria de Abril"`)                                      |
| `wanderlog_rename_trip`               | Rename a trip (1 to 200 characters)                                                                             |
| `wanderlog_add_section`               | Create a uniquely named custom list (or reuse it with `exist_ok`), optionally after another one                 |
| `wanderlog_update_section`            | Rename a custom list while preventing duplicate headings                                                        |
| `wanderlog_delete_section`            | Permanently delete a custom list and all blocks inside it                                                       |
| `wanderlog_list_journal`              | List journal (travelogue) stops, optionally filtered by title or date                                           |
| `wanderlog_add_journal`               | Add a journal stop: a place + date/time + text entry                                                            |
| `wanderlog_edit_journal`              | Edit a journal stop's title, text, or date/time (or the journal summary)                                        |
| `wanderlog_remove_journal`            | Remove a journal stop by title (with an optional date filter)                                                   |

### Export an itinerary

Call `wanderlog_export_itinerary` with `trip_key` and `format` (`markdown`, `csv`, or `ics`). Optional `start_date` and `end_date` use inclusive `YYYY-MM-DD` boundaries. A range includes overlapping entries in full and omits undated items. Each result has `text` and `next_cursor`. Use the same options with `cursor` for subsequent pages. Save each calendar page as its own .ics file. When joining CSV pages, retain one header.

Calendar exports keep local floating times by default. Supply `timezone`, such as `Asia/Taipei`, to convert every timed entry with one IANA zone. For trips spanning zones, use floating times and verify reservation times separately. The export includes supported booking schedules and locations. It omits booking codes, traveler names, attachment files, and private links. CSV neutralizes cells that spreadsheet apps may interpret as formulas.

### Check a schedule and preview edits

Use `wanderlog_check_conflicts` with a trip key and optionally a day. It compares gaps between timed visits with estimated travel times and checks weekly opening intervals, including breaks and overnight hours. Check holidays, local time zones and live traffic separately. Missing or unrecognized data is skipped. One check can fetch trip resources once and make up to four directions and four place detail calls beyond the trip read.

For tools exposing both `preview` and `preview_token`, set `preview: true` to see a summary without saving. After approval, repeat the same inputs with `preview: false` and the returned token. A token is single-use and lasts up to ten minutes in the same server process (up to 256 pending previews). Preview again if the trip or resolved changes differ. Omitting both controls keeps the original immediate write behavior. This covers place, list, day, booking, mode, budget, journal and checklist edits. REST actions such as creating or sharing trips have no such preview. Restore and batch tools retain their separate controls.

### Batch additions and date shifts

Both tools default to `preview: true`. Review the changes, then repeat with `preview: false` to validate the current trip and submit one operation. A preview does not reserve the trip version. For stable place selection, use the returned IDs.

If another editor changes the trip during submission, the tools check the saved destinations and contents or the full set of shifted dates and bookings. If a tool reports that Wanderlog saved a change but verification failed, read the trip before retrying. Repeating the request can duplicate places or shift the dates twice.

- `wanderlog_batch_add_places` takes a nonempty `places` array. Supply exactly one of `place_id` or `place` per item. A name must have exactly one search result. Omit `day` to append to Places to visit. Times use local HH:mm. Set `overnight: true` for a visit ending after midnight. An ambiguous or invalid item stops the entire batch.

```json
{
  "trip_key": "YOUR_TRIP",
  "places": [
    {
      "place_id": "FIRST_ID",
      "day": "day 1",
      "start_time": "09:00",
      "end_time": "10:30",
      "note": "Use the north entrance"
    },
    { "place_id": "SECOND_ID", "day": "2028-02-29" }
  ],
  "preview": true
}
```

- `wanderlog_shift_trip_dates` with `{"trip_key":"YOUR_TRIP","days":-2}` previews moving the trip two days earlier. Positive integers move it later. It preserves day contents and local times, moving existing dates on hotel, flight, train, bus, ferry and rental car records. Missing booking dates stay unset. **Actual reservations are unchanged.** Expenses and journal entries are untouched.

### Sharing and managing access

Use `wanderlog_list_collaborators` for current editors. The trip owner also sees invitation records. `wanderlog_list_members` includes contributors for expense splitting and may include people who no longer edit the trip.

- For a viewer, call `wanderlog_get_view_link` with `trip_key`. Both `show_notes` and `show_reservations` default to `false`. Only enable them when the user wants to share those details. Anyone with the link can view the chosen content. Creating a link does not send it, revoke earlier links or change an editor's role.
- For an editor, confirm the recipient, then call `wanderlog_invite_collaborator` with `trip_key`, `email`, an optional `message` and `confirm: true`. This requests a real invitation. Wanderlog can return just an invitation ID even after acceptance. The record alone cannot confirm delivery or acceptance. Check with the recipient before retrying. The tool blocks additional invitations when it cannot identify an existing recipient.
- To revoke edit access, confirm the exact username from the editor list and call `wanderlog_remove_collaborator` with `trip_key`, `username` and `confirm: true`. Existing links remain usable. The tools do not change a named user's role directly.

The owner manages invitations, editor removal and view-link settings. Use `wanderlog_get_trip_url` for opening the trip yourself. Its default link grants edit access. Requests for an unavailable view or suggestion link fail without returning an edit link.

### Photos and attachments

Owners and editors can use `wanderlog_list_trip_media` with `trip_key` and an optional 1-based `page`. Each page lists up to ten itinerary blocks with their section, position, `media_ref`, photo count and numbered attachment names where available. The tool skips blocks with unsupported media and reports how many it skipped. Photo positions follow the order in Wanderlog. For `wanderlog_update_trip_media`, provide the trip key, the current reference and one of these operations.

| Operation                                      | Parameters                                                               |
| ---------------------------------------------- | ------------------------------------------------------------------------ |
| Move the second photo to the front             | `kind: "photo"`, `action: "move"`, `position: 2`, `new_position: 1`      |
| Detach the first file after confirmation       | `kind: "attachment"`, `action: "remove"`, `position: 1`, `confirm: true` |
| Append missing suggested photos from Wanderlog | `kind: "photo"`, `action: "refresh"`                                     |

Both photos and attachments support moving and removing. Refresh can bring back previously removed place photos. If the block moves or its media changes, list it again to get a fresh reference. Removing a reference leaves the stored file alone. Local file uploads and journal media are outside these tools' scope.

### Copying itineraries and removing bookings

- For a single place or note, use `wanderlog_copy_block` with `block: "Museum"` or `block: "note: Bring tickets"`. Supply one destination, either `target_day: "day 3"` or `target_section: "Places to visit"`. Use `source_day` to narrow repeated names.
- For a day, use `wanderlog_copy_day` with `source_day: "day 1"` and `target_day: "day 3"`. It inserts all places, notes and checklists together, keeping times and checked items. A booking or unsupported block stops the entire copy. The destination retains its date, heading, map style and existing blocks.
- Both tools append by default. Use `position: 1` to insert at the beginning. Copies have new IDs. Neither operation duplicates expenses.
- To duplicate an entire trip, use `wanderlog_copy_trip` with the source `trip_key` and an optional `title`. Wanderlog creates a new trip that can include sensitive booking and budget data. Check its visibility before sharing. If the operation is interrupted, check your trip list before retrying. If only the rename failed, use `wanderlog_rename_trip` with the new key.
- For an itinerary booking, use `wanderlog_remove_booking` with `kind` set to `hotel`, `transit`, `rental_car` or `flight`. For example, pass `kind: "flight"` and `booking: "XY123 DEN-SEA"`. A hotel name, transit or rental route, or a 1-based `booking: "#2"` within that kind across the full trip also works. Always use the `#` prefix for an index. If numbering changes during a queued removal, read the itinerary again. Confirm the selection first. Related expenses remain in the budget. Contact the provider separately to cancel a reservation.

### Editing trip details

- To change a flight, pass the current `flight: "XY123 DEN-SEA"` and only the changed fields to `wanderlog_edit_flight`. For example, use `new_flight: "XY456"` and `arrive_time: "14:30"`. Changing carriers requires `airline_name`. When changing airports, check the returned airport names. These edits affect the itinerary only.
- To move a standalone note with `wanderlog_move_block`, pass `block: "note: Bring tickets"`, `source_day: "day 1"` and `target_day: "day 2"`. The note goes to the end of day 2 unless you specify `position`, `before` or `after`. If another editor changes the note during the move, inspect the trip before retrying. The tool attempts to save a local itinerary backup with those edits and reports its ID.
- To rename an item with `wanderlog_edit_checklist_item`, pass `checklist: "Packing"`, `item: "Camera"` and `new_text: "Camera and battery"`. Use `item_position` to distinguish duplicates. The checked state stays the same.
- To review multiple visits, call `wanderlog_batch_annotate_places` with `trip_key`, `preview: true` and `edits: [{"place":"Station on day 1","start_time":"09:00"},{"place":"Museum","start_time":"10:15","duration_minutes":45,"append_note":"Bring tickets"}]`. Unknown fields such as `dry_run` are rejected. Repeat with `preview: false` to save. Each call resolves the current trip again. Use one edit per visit. Missing, ambiguous, repeated or invalid targets prevent the entire write. Check the trip before retrying an unverified write, especially when appending notes.
- To schedule a 90-minute visit, pass `place: "Museum"` and `duration_minutes: 90` to `wanderlog_annotate_place`. The tool calculates the end time from the existing start or a supplied `start_time`. Omit `end_time` and include `overnight: true` if the visit crosses midnight.

- Use `wanderlog_list_members` to find usernames for expenses. The list covers registered contributors and editors available in the trip data.
- For map markers, use the exact list name or day number from `wanderlog_list_sections`, such as `section: "Places to visit"` or `day: "day 2"`. Day numbers include undated days. An ISO date works if it identifies one day. Supply a hex `color` like `#17b978`, an `icon` (`map-marker`, `bed`, `airplane`, `subway`, or `car`), or both.
- Repayments record a ledger entry only. Use `from` and `to` usernames, a positive `amount` and ISO `currency`. Confirm an intentional repeat before setting `allow_duplicate: true`.
- To remove a repayment, use the same members, amount and currency. If several match, `wanderlog_remove_payment` returns their timestamps without deleting anything. Pass `candidate_page: 1`, `2`, etc. to preview ten matches at a time. To delete one, omit `candidate_page` and pass its unique `paid_at`. If the timestamps do not distinguish the records, check the ledger in Wanderlog.
- Pass `enabled: true` or `false` to `wanderlog_set_simplify_debt` to change the trip setting. The budget summary still reports each member's net balance separately by currency.
- To move a checklist item, pass `checklist: "Packing"`, `item: "Passport"` and `position: 1` to `wanderlog_reorder_checklist_items`. To remove just that item, use `wanderlog_remove_checklist_item` with the same checklist and item. Both match exact text ignoring case and treating runs of whitespace, including line breaks, as a single space. For duplicates, also provide the current 1-based `item_position`. Select a checklist by exact title or `id:<blockId>`, optionally within a day.
- To walk to the museum on day 2, call `wanderlog_set_travel_mode` with `day: "day 2"`, `place_ref: "Museum"` and `mode: "walking"`. The mode belongs to the destination and moves with it. Other options are `driving`, `transit` and `default` (clear the override). See the saved mode in the detailed trip view. If "First Avenue" could also mean the first stop containing "Avenue", use "1st First Avenue" to select the first occurrence of the full name.
- To edit a rental car, pass `rental: "#1"` and the changed fields, e.g. `dropoff_time: "17:00"`, to `wanderlog_update_car_rental`. Count only rental cars in the full trip. An exact location, route (`Airport -> Downtown`) or `id:<id>` also works. An empty confirmation number clears it. This only changes the itinerary record. Contact the provider to change a reservation.

Hotel and transit edits use separate indices in listing order across the full trip. Use `#2` for a hotel marked `[hotel #2]` in `wanderlog_get_trip`. For transit, count from the full trip listing because a day-filtered view can omit earlier bookings. A bare number can also match an exact name. Ambiguity and not-found errors list every booking of that type with its index where available. Hotels hidden from the trip listing require a usable `id:<id>` and have no index.

### Copying to another trip and reviewing changes

For `wanderlog_copy_between_trips`, use the destination as `trip_key` and the read-only source as `source_trip_key`. Map days or lists with `items`, for example `[{"source_day":"day 2","target_day":"day 1"},{"source_section":"Museums","new_section":"Art"}]`. Select one place with `place_ref`. Review the preview, then repeat with `preview: false` and `preview_token`. Unsupported bookings cause the whole request to fail. Copies retain media references, attribute copied content to the current user and clear votes. Expenses are excluded.

Use `wanderlog_diff_backup` with `trip_key` and `backup_id` for changes since a backup. Add `compare_backup_id` to compare two snapshots of the same trip. The report matches sections and blocks by ID and lists changed fields without exposing private values.

Use `wanderlog_list_operations` to find an `operation_id` for an acknowledged section or block edit, including a batch. Pass it with `trip_key` to `wanderlog_undo_operation`. Preview first, then approve with `preview: false` and the returned `preview_token`. Undo saves a safety backup before submitting. It rejects structural changes or edits to affected items. History expires after one hour or on restart and is limited to 100 records and 4 MiB per process. Unsupported edits, unverified submissions and records containing suspected credentials are omitted.

### Backing up and restoring an itinerary

Run `wanderlog_backup_trip` with `trip_key` and keep the returned `backup_id`. Archives can contain private trip details. They live on the MCP server under `~/.wanderlog-mcp/backups` by default. Set `WANDERLOG_BACKUP_DIR` to use persistent storage. Expenses, journal entries, trip settings and attachment files are excluded.

1. Ask collaborators to pause editing. Call `wanderlog_restore_trip` with the same `trip_key`, the `backup_id` and `dry_run: true`. The preview makes no writes.
2. Review the current and backup versions and the counts of additions, removals, moves and edits. Moving a block between lists counts as a removal and an addition. Older backups show a null backup version. If the itinerary already matches, stop here.
3. After the user approves the changes, repeat the call with the same trip and backup, replacing `dry_run` with `confirm: true` and the returned `preview_token`. The tool saves a safety backup before writing.

A trip change or server restart invalidates the preview. Preview again and get fresh approval. Edits to the same field or a deleted item can still be overwritten while the write is in flight. If a conflict is reported, inspect the trip and any recovery backups before retrying.

### Managing custom lists

Custom sections are undated lists outside Wanderlog's protected default/system sections.
Create one with `wanderlog_add_section`, rename it with `wanderlog_update_section`, and delete
it with `wanderlog_delete_section`. Deleting is destructive: every block in that section is
removed. Section headings used by these tools must be unique (matching ignores case); ambiguous
or duplicate targets return errors without submitting a mutation. Pass `exist_ok: true` to
`wanderlog_add_section` to reuse a list that already exists under an equivalent name.

`wanderlog_list_sections` shows every list, day and reservation section with its item count.
`wanderlog_add_place`, `wanderlog_add_note` and `wanderlog_add_checklist` take a `section`
argument to add straight into a list. List names are matched forgivingly ("coffee and pastries"
finds "Coffee & Pastry", "museum" finds "Museums"), and an unknown name returns the available
lists instead of falling back to `Places to visit`.

### Moving places between lists and days

`wanderlog_move_place` moves the existing place block rather than creating a copy, so its note,
start/end time, images, booking fields, and unknown metadata travel with it. Supply exactly one
destination: `target_section` for an undated custom list (or `Places to visit`), or `target_day`
for `day 2`, `May 4`, or an ISO date such as `2026-05-04`.

Pass `place_refs` instead of `place_ref` to move many places at once. Every reference is
resolved first and the moves are submitted as one atomic change, so either all of them move or
none do.

An optional `position` is 1-based among places at the destination; omit it to append after the
last place. If a place name occurs more than once, qualify `place_ref` with an ordinal, a day or
a list, for example `2nd Starbucks on day 3` or `Louvre in Places to visit`. Ambiguous places, duplicate section headings,
unknown days, and out-of-range positions return errors without submitting a mutation.

### Reordering places and custom lists

Use `wanderlog_sort_day` with `trip_key` and `day` (for example, `day 2` or `2026-05-04`) to
sort places by local start time. Places in the same minute keep their relative order.
Notes, checklists and places with missing or invalid start times stay in their original slots.
A month and day such as `Jan 1` works across calendar years when it matches one day.
If several days match, use the day number from `wanderlog_list_sections`.
Sorting requires a valid, unique section ID.
An already sorted day requires no write.

`wanderlog_reorder_places` changes one place's 1-based position within exactly one `section` or
`day`. `wanderlog_reorder_sections` similarly changes one custom list's position among custom
lists only. Both operations move the original object intact; they do not rebuild or truncate
metadata. Position 1 selects the first place/list, and the current count selects the last.

If a move or reorder is not confirmed, read the trip before retrying. Both
`wanderlog_move_place` and `wanderlog_reorder_places` resolve references on each call.
After moving the second Starbucks, for example, the same reference may select a different visit.

## Prerequisites

- **Node.js 22 or newer**
- **A [Wanderlog](https://wanderlog.com) account**
- An MCP-compatible client: Claude Code, Claude Desktop, OpenAI Codex, Cursor, VS Code, or any stdio MCP host

## Setup

### Step 1 — Build the fork from GitHub

```bash
git clone https://github.com/KinJih/wanderlog-mcp
cd wanderlog-mcp
npm ci
npm run build
```

Your MCP client launches the server with `node dist/index.js`. In the client examples below, replace `/absolute/path/to/wanderlog-mcp/dist/index.js` with the full path to the built file on your machine.

### Step 2 — Get your Wanderlog session cookie

Wanderlog doesn't have a public API, so wanderlog-mcp authenticates using your browser session cookie (`connect.sid`). The local server sends it to Wanderlog to authenticate requests.

**Treat it like a password** — it grants the same access you have in the Wanderlog UI.

#### Chrome / Edge

1. Go to [wanderlog.com](https://wanderlog.com) and log in
2. Press `F12` to open DevTools
3. Click the **Application** tab
4. In the left sidebar expand **Storage → Cookies → https://wanderlog.com**
5. Find the row where **Name** is `connect.sid`
6. Click the row, then double-click the **Value** cell and copy the full string — it starts with `s%3A` and is ~100 characters long

#### Firefox

1. Go to [wanderlog.com](https://wanderlog.com) and log in
2. Press `F12` to open DevTools
3. Click the **Storage** tab
4. In the left sidebar expand **Cookies → https://wanderlog.com**
5. Find `connect.sid` in the table, click it, and copy the **Value**

> **Why can't I use `document.cookie` in the console?**
> Wanderlog sets `connect.sid` with the `HttpOnly` flag, which deliberately blocks JavaScript from reading it (XSS protection). DevTools bypasses this restriction — that's why it works and the console doesn't.

### Step 3 — Configure your MCP client

#### Claude Code

```bash
claude mcp add --env WANDERLOG_COOKIE="s%3A...your value here..." \
  --transport stdio wanderlog-mcp -- node "/absolute/path/to/wanderlog-mcp/dist/index.js"
```

#### Claude Desktop

Edit `claude_desktop_config.json`:

- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`
- **Linux:** `~/.config/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "wanderlog": {
      "command": "node",
      "args": ["/absolute/path/to/wanderlog-mcp/dist/index.js"],
      "env": {
        "WANDERLOG_COOKIE": "s%3A...your value here..."
      }
    }
  }
}
```

Restart Claude Desktop after saving.

#### Cursor

Settings → MCP → Add server, or edit `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "wanderlog": {
      "command": "node",
      "args": ["/absolute/path/to/wanderlog-mcp/dist/index.js"],
      "env": {
        "WANDERLOG_COOKIE": "s%3A...your value here..."
      }
    }
  }
}
```

#### VS Code (GitHub Copilot)

Add to your workspace `.vscode/mcp.json`:

```json
{
  "servers": {
    "wanderlog": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/wanderlog-mcp/dist/index.js"],
      "env": {
        "WANDERLOG_COOKIE": "s%3A...your value here..."
      }
    }
  }
}
```

#### OpenAI Codex

Edit `~/.codex/config.toml`:

```toml
[mcp_servers.wanderlog]
command = "node"
args = ["/absolute/path/to/wanderlog-mcp/dist/index.js"]

[mcp_servers.wanderlog.env]
WANDERLOG_COOKIE = "s%3A...your value here..."
```

Run `/mcp` inside Codex to confirm the server loaded.

### Step 4 — Verify

Ask your agent: _"What trips do I have in Wanderlog?"_

It should call `wanderlog_list_trips` and return your account's trips. If it fails, see [Troubleshooting](#troubleshooting) below.

## Configuration

### Codex Cloud HTTP Secrets

For the stdio server, bind an HTTP Secret to `WANDERLOG_COOKIE` and allow `wanderlog.com`. Store only the browser's **connect.sid value** in the vault, without the `connect.sid=` prefix. The server adds the prefix and passes the Cloud marker unchanged to the proxy for REST and WebSocket requests. Use Node.js 24.14+ with the Cloud HTTPS proxy enabled. In this mode the server enables Node's process-wide environment proxy support. Keep the marker out of MCP client authorization headers and local files.

### Itinerary optimization

Set `WANDERLOG_ENABLE_OPTIMIZATION=1` in the MCP server environment to enable both optimization tools. They require only the usual Wanderlog session. The planner runs locally without Wanderlog Pro or an additional LLM API key.

Call the read-only `wanderlog_optimize_itinerary` with `trip_key` and `days` to plan one to seven selected days with up to sixteen existing places. Use `first_place` and `last_place` to pin a day's endpoints. Timed places stay fixed by default. Set `fixed: false` on a flexible timed visit to let it move, and set `allow_day_changes: true` to permit moving flexible visits between selected days. Untimed visits default to 60 minutes unless you supply a duration. Correct invalid saved times before planning.

Use `stops[].earliest` and `stops[].latest` for inclusive local start times in 24-hour HH:MM format. Early arrivals wait. A visit may finish after `latest` if it fits the day and opening hours. A fixed start must also fit the window. For an untimed stop marked `fixed: true`, the proposed time is for planning only. Applying the proposal leaves its saved times empty. Detected lodging stays on its original day even with day changes enabled. Detection uses hotel bookings, Hotels section place IDs, lodging types and common lodging names.

Set daily limits for stop count, active minutes, and walking distance. Use up to four meal windows or fixed reservation intervals on each day, including intervals inferred from bookings. To mark a reservation, set the interval's duration to its full length. Opening hours can contain multiple intervals and continue past midnight. Check holiday hours, time zones, and any bookings with incomplete times before approving.

The result compares before and after order, local times, travel time and trade-offs. Times are local minutes from midnight. For example, 1500 means 01:00 the next day. The planner uses cached routes, looks up at most 15 directions pairs for search and reserves up to 15 more to verify the proposed legs. It recalculates the schedule with the new routes, preferring fewer estimates. It labels route data, straight-line estimates, and missing legs. A hard walking-distance cap requires a known distance for every walking leg. The search is deterministic for the supplied data and can report infeasibility, missing inputs, or a search limit.

Review the exact proposal with the user. A current, feasible proposal with pending edits can return an `approval_token`. After explicit approval, pass the same inputs and the token to `wanderlog_apply_itinerary_optimization` within ten minutes in the same MCP server process. The single-use approval binds the account, trip, snapshot version and contents, and exact planned edits.

Apply rechecks the live snapshot and compares it with REST immediately before submitting one ShareDB operation. The operation updates flexible place order and times, preserving fixed reservations and unselected blocks. Travel-mode overrides and meal breaks are planning inputs. The tool saves a local safety backup before sending and checks the outcome against REST and a fresh WebSocket subscription after sending.

Pause collaborative editing while applying. A server-side edit that arrives between the final check and Wanderlog processing the request may still overlap with the write. ShareDB can accept an operation based on an older snapshot.

After authentication and input validation, apply returns a JSON object in the MCP text content. Read `status` alongside `isError` before deciding how to proceed.

| Status             | What happened                                                          | Next action                                            |
| ------------------ | ---------------------------------------------------------------------- | ------------------------------------------------------ |
| `applied`          | REST and a fresh WebSocket subscription confirmed the approved change. | Keep the `backup_id` for recovery.                     |
| `stale`            | Approval or snapshot validation stopped the write before sending.      | Review a new proposal.                                 |
| `preflight_failed` | An account, trip, or backup check failed before sending.               | Resolve the failure and review a new proposal.         |
| `rejected`         | The submit path confirmed the operation did not apply.                 | Re-read the trip and review a new proposal.            |
| `unverified`       | The operation may have been saved.                                     | Read the trip before a new preview, retry, or restore. |

Only `applied` indicates success. When available, a `rejected` result includes `write_outcome`: `not_sent` means the WebSocket closed before sending, and `rejected` means Wanderlog rejected the submission. In either case, read the trip and request a new proposal and approval. An unverified result may include a `concurrent_backup_id` for a separately saved concurrent snapshot. Only a verified apply can be reviewed with `wanderlog_list_operations` and undone with `wanderlog_undo_operation` when the itinerary permits it.

### WebSocket timeout

Set `WANDERLOG_WS_TIMEOUT_MS` in the server environment to change the timeout for each WebSocket handshake, subscription, and submit acknowledgement. The default is 30,000 ms. For a large trip that takes several minutes to subscribe, try `300000`. Values must be decimal integers from 1 through 600000 ms (10 minutes). An invalid value stops startup with a configuration error.

If a write times out waiting for an acknowledgement or the connection closes after sending, read the trip with `wanderlog_get_trip` before retrying. The write may already be saved.

## Refreshing your cookie

The cookie lasts about a year but can die sooner if you log out of wanderlog.com, change your password, or Wanderlog revokes the session. When that happens every tool call returns:

> **Wanderlog session invalid or expired** — Capture a fresh connect.sid cookie from wanderlog.com DevTools and update WANDERLOG_COOKIE in your MCP config.

Repeat Step 2 above, update your config, and restart your MCP client.

## Troubleshooting

**Server starts but list_trips returns an auth error**
Your cookie is expired or wrong. Re-capture it from DevTools and update your config.

**`node dist/index.js` waits without displaying a prompt**
The server speaks stdio MCP — it's designed to be launched by an MCP host, not run directly in a terminal. Run it through Claude Code or Claude Desktop as described above.

**Tools work but the agent ignores notes/checklists**
The server injects instructions into the MCP `initialize` response that tell the agent to interleave places and notes and add checklists. This works reliably with Claude. Other clients may vary.

## Security

- The cookie is stored only in your MCP client config, never committed or logged
- wanderlog-mcp runs entirely on your machine — there's no relay server
- The startup auth probe validates your cookie without printing its value
- To revoke access: log out of wanderlog.com (invalidates all sessions), then re-capture

## Known limitations

The server uses Wanderlog’s private web-client API, which may change without notice.

When a trip has no Flights section, adding its first flight creates one with an `airplane` marker and color `#3d8ed8`. These values are unverified because every captured trip already had a Flights section. Adding a flight to an existing section preserves its appearance.

On a cold `wanderlog_get_trip` read, the server starts live synchronization and switches to a REST read after five seconds if the live snapshot is still pending. Concurrent reads of the same trip share an in-flight REST fallback. The background subscription continues warming the cache. The five seconds cover the wait for live synchronization. REST latency adds to the total, and the WebSocket timeout is configured independently. [Upstream PR #93](https://github.com/shaikhspeare/wanderlog-mcp/pull/93)

## Contributing

Pull requests are welcome. Before submitting:

```bash
npm run build && npm run test
```

For changes to transport or tool code, also run:

```bash
npm run test:integration
```

## Credits

- Ali Shaikh (shaikhspeare) created the original server. [Upstream repository](https://github.com/shaikhspeare/wanderlog-mcp)
- Zichen Zhang (u8cat) added flights, note and place positioning, `append_note`, note support in `wanderlog_move_block`, and `wanderlog_get_trip` refresh. [u8cat fork](https://github.com/u8cat/wanderlog-mcp)
- markmace contributed custom-list matching, list creation and discovery, and batch place moves. [Upstream PR #106](https://github.com/shaikhspeare/wanderlog-mcp/pull/106)

## License

MIT — see [LICENSE](LICENSE)

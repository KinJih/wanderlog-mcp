# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased][Unreleased]

### Security

- Update the development-only `minimatch` lockfile entry from 11.0.12 to 11.0.31 and its transitive dependencies to address moderate advisories.

### Fixed

- Limit the REST pre-check and fallback to ten seconds for headers and body. Each cold reader has its own deadline and can return a live snapshot from the original or a replacement subscription.
- Transfer reads and writes waiting for a live snapshot to the replacement subscription on refresh. Cache clear retires pending subscriptions and prevents retired connections from repopulating the cache.

## [1.0.0]

### Fixed

- Mark place moves and reorders as non-idempotent because ordinal references can select another visit on retry.
- Record optimization undo history only after REST and a fresh subscription confirm the result. Explain when the socket closed before submission.
- Keep private request paths, response excerpts and upstream error messages out of REST and ShareDB diagnostics.

- Advise callers to check the trip list when Wanderlog cannot confirm a create request. Advise callers to read the trip when a WebSocket error cannot be attributed to the pending operation or a confirmed write cannot be applied to the local snapshot.
- Warn callers to read the trip before retrying when a pending WebSocket write loses its acknowledgement through a timeout or disconnect. Optimization apply reports a closed socket before sending and an upstream rejection separately in the optional `write_outcome` field.

- Share a pending REST fallback across concurrent itinerary reads of the same trip to avoid duplicate requests during a slow subscription.
- Mark trip listing and itinerary reads as read-only in MCP tool metadata.
- Mark seven additional read tools as read-only, identify trip creation as non-idempotent, and describe hotel search as able to change the session currency preference.
- Add MCP annotations to the remaining tools and omit account identifiers from the stdio authentication log.

## [0.9.0]

### Added

- Set `WANDERLOG_ENABLE_OPTIMIZATION=1` to enable read-only itinerary proposals and a separate approval tool. Plan up to seven days and sixteen existing places with fixed endpoints and reservations, overnight and split opening hours, flexible durations, meal breaks, walking limits, and daily workload constraints.
- `wanderlog_optimize_itinerary` compares orders, local times, route data and trade-offs. It uses cached routes and up to 15 directions requests per plan, labels estimates and missing data, and explains infeasible constraints or a search limit.
- `wanderlog_apply_itinerary_optimization` requires a single-use token tied to the account, trip, snapshot, inputs and exact changes. It saves a safety backup, compares the live snapshot with REST before submission, and verifies one ShareDB operation against REST and a fresh WebSocket subscription. Inspect the trip on an unverified result because an overlapping edit or lost acknowledgement can leave a write applied.

## [0.8.0]

### Added

- Export full trips and date ranges to Markdown, CSV and iCalendar with bounded pages and optional calendar time-zone conversion.

- Copy places, lists and days between trips with a preview and new IDs.
- Compare local itinerary backups, list recent edits and undo a recorded operation with a safety backup.

- Schedule checks now report short travel gaps and weekly opening-hour conflicts, including overnight intervals.
- Added optional preview and one-use approval tokens for trip edits, including bookings, places, sections and dates.

- `wanderlog_batch_annotate_places` previews or applies notes and scheduling changes to up to 50 existing visits in a single submission.
- The stdio server supports Codex Cloud HTTP Secrets for Wanderlog REST and ShareDB WebSocket authentication.
- `wanderlog_batch_add_places` validates and appends multiple places in order. `wanderlog_shift_trip_dates` moves days and booking records together. Both preview by default and write only with `preview: false`.
- `wanderlog_sort_day` sorts timed places within one day by local start time while preserving untimed positions and ties. Based on [upstream PR #112](https://github.com/shaikhspeare/wanderlog-mcp/pull/112).

### Fixed

- Month and day references such as `Jan 1` now match itinerary dates across calendar years. Ambiguous matches require a day number or a unique full date.
- Place edits preserve image-only notes when appending, verify Markdown lists and final time ranges, and respect list boundaries even when section IDs repeat. Batch edits reject unknown preview flags.
- `wanderlog_sort_day` checks the day’s section ID before writing and again when verifying the saved order.

### Security

- Update the transitive Hono dependency to resolve GHSA-fchq-xxfc-3c5m.

## [0.7.0] - 2026-12-19

### Added

- `wanderlog_list_collaborators`, `wanderlog_invite_collaborator` and `wanderlog_remove_collaborator` manage trip editors. `wanderlog_get_view_link` lets the owner choose whether to include notes and reservations. Collaboration endpoints adapted from ajivatthamaka/wanderlog-mcp commit 5a43e2e (MIT).
- `wanderlog_list_trip_media` and `wanderlog_update_trip_media` list, reorder and detach itinerary media. Places can also refresh suggested photos without replacing existing photos.
- `wanderlog_remove_booking` removes an itinerary record for a hotel, transit leg, rental car or flight while keeping expenses.
- `wanderlog_copy_block` copies a place or note to a day or list. `wanderlog_copy_day` inserts a day's stops, notes and checklists together.
- `wanderlog_copy_trip` creates a separate trip using Wanderlog's copy endpoint and optionally renames it. The copy and booking workflows draw on ajivatthamaka/wanderlog-mcp commit 5a43e2e (MIT).
- `wanderlog_edit_flight` now edits the flight code, airline, airport pins, confirmation number, travelers and notes alongside dates and times. Detailed trip views show flight notes.
- `wanderlog_move_block` moves standalone notes between itinerary days while preserving their formatting and attachments.
- `wanderlog_edit_checklist_item` replaces one item's text without changing its checked state.
- `wanderlog_annotate_place` accepts `duration_minutes` to calculate the end time of a visit.

### Fixed

- Collaborator lists no longer label all invitation records as pending. An ID alone does not establish acceptance status.
- Editor invitations now send an email recipient object matching the Wanderlog web client. Earlier requests used plain strings and could return success without creating an invitation record.
- Editor invitations now require a matching recipient before reporting success. The tool does not retry an unverified send.
- `wanderlog_get_trip_url` no longer falls back to the edit key when a view or suggestion link is unavailable or malformed.
- Collaborator tools stop before sending duplicate invitations or removing an editor whose identity is ambiguous.
- Media updates reject stale block positions and verify the resulting media list, including removal of the last attachment. Unsupported media in one block no longer prevents listing the others.
- Queued booking removals stop if an index now selects another record. Copy operations check destination changes, avoid IDs retained by expenses and validate trip copy responses.
- Flight edits reject known non-airport locations, matching endpoint pins and duplicate legs with differently formatted flight codes.
- Checklist and place references use the day numbers from the section list. Ambiguous ordinal names and repeated dates require clarification.
- Cross-day note moves now flag concurrent edits to the note and attempt to save a local recovery backup.

## [0.6.0] - 2026-12-19

### Added

- `wanderlog_set_section_style` edits marker colors and icons for lists and days.
- `wanderlog_add_payment` and `wanderlog_remove_payment` record and remove repayments between registered members. Unfiltered expense lists show full payment timestamps to distinguish duplicates.
- `wanderlog_set_simplify_debt` changes the trip's debt simplification setting.

- `wanderlog_remove_checklist_item` and `wanderlog_reorder_checklist_items` remove and move individual checklist items by exact text.
- `wanderlog_list_members` lists registered contributors and editors for expense splitting.
- `wanderlog_set_travel_mode` saves or clears the travel mode for a destination on a given day. Detailed trip views include the saved mode.
- `wanderlog_update_car_rental` edits pickup and drop-off locations, dates, times and the confirmation number in the itinerary.

### Fixed

- Section markers follow the names and day numbers in `wanderlog_list_sections`, including the default list and undated days. Repeated dates require a day number.
- Repayment matching uses currency precision. Removal shows matching timestamps and supports read-only previews with `candidate_page`. Unrelated concurrent payments no longer cause a verification error.

- Checklist item edits now match the whitespace shown in trip views and require a position for duplicate text.
- Setting travel mode and reordering places now require clarification when a full name such as First Avenue and an ordinal would select different stops.

## [0.5.0] - 2026-12-14

### Added

- `wanderlog_set_budget` sets a trip limit or clears it by storing zero. `wanderlog_get_budget_summary` compares spending in the limit currency only and reports spending and balances separately by currency. Optional conversion uses Wanderlog rates when coverage is complete. Adapted from ajivatthamaka/wanderlog-mcp commit ee69ae2 (MIT).
- Expenses support `paid_by` and `split_with` on add and `new_paid_by` and `new_split_with` on edit. Shared trip lists show payers and splits, plus recorded payments when unfiltered. Adapted from shaikhspeare/wanderlog-mcp PR #96 (d8bc9c7, Lucas Klaassen, MIT).

- `wanderlog_get_travel_times` reports travel times and distances for a day or a pair of places without changing the trip. Adapted from ajivatthamaka/wanderlog-mcp commit ee69ae2 (MIT).
- `wanderlog_check_conflicts` checks a trip or one day for scheduling overlaps, invalid times, and booking date conflicts without changing the itinerary. Adapted from shaikhspeare/wanderlog-mcp PR #94 (Drakodelic, MIT).
- `wanderlog_get_trip` shows place opening hours when available in the detailed view. Adapted from lgf2111/wanderlog-mcp commit 4114265 (MIT).
- `wanderlog_rename_trip` changes a trip's title. Adapted from lgf2111/wanderlog-mcp commit f8f23d3 (MIT).
- `wanderlog_remove_checklist` deletes a whole checklist by exact title or `id:<blockId>`, optionally filtered by day. Untitled checklists require an ID. Adapted from lgf2111/wanderlog-mcp commit 796ee53 (MIT).
- `wanderlog_backup_trip` saves itinerary sections and their blocks to a local JSON archive. Set `WANDERLOG_BACKUP_DIR` to keep archives on a persistent volume. The default is `~/.wanderlog-mcp/backups`, with files grouped by account. Archives can contain private trip details.
- `wanderlog_restore_trip` restores those sections to the same trip with matching dates and schema version. First use `dry_run: true` to review changes. Applying them requires `confirm: true` and the `preview_token` for that trip version. The tool saves a safety backup before submitting changes. Restore updates individual sections, blocks, and fields. Pause collaborative editing during restore. A version conflict can still overwrite edits to the same field or deleted items. The tool reports conflicts and attempts to archive concurrent changes received before acknowledgement. Expenses, journal entries, trip settings, and attachment files are outside the scope. The restore design draws on shaikhspeare/wanderlog-mcp PR #95 (MIT), with account-scoped storage inspired by ajivatthamaka/wanderlog-mcp (MIT).
- `wanderlog_add_hotel` accepts an optional `confirmation_number` and preserves leading zeroes. Adapted from ajivatthamaka/wanderlog-mcp commit ee69ae2 (MIT).
- `wanderlog_update_hotel` edits check-in or check-out dates, the confirmation number, or the guest list. Select by exact hotel name, list index, or `id:<id>`. Adapted from ajivatthamaka/wanderlog-mcp commit ee69ae2 (MIT).
- `wanderlog_update_transit` edits the operator, stations, schedule, or confirmation number of an existing ferry, bus, or train leg. Select by exact station name or route, list index, or `id:<id>`. Adapted from ajivatthamaka/wanderlog-mcp commit ee69ae2 (MIT).

### Changed

- On a cold read, `wanderlog_get_trip` switches to a fresh REST request after five seconds or an earlier WebSocket timeout. Writes still wait for live sync. Adapted from shaikhspeare/wanderlog-mcp PR #93 (8056607, MIT).
- `wanderlog_get_trip` shows hotel booking indices in concise and detailed views. Booking error listings flag block IDs shared by multiple blocks as duplicates.

### Fixed

- Refresh the trip cache after a write overlaps with a collaborator's change, so later edits target the correct itinerary blocks.

### Security

- Update the MCP SDK's transitive runtime dependencies `express-rate-limit` to 8.5.1 and `ip-address` to 10.7.4 to resolve six `ip-address` advisories.

## [0.4.0] - 2026-12-10

First release of the community fork, [KinJih/wanderlog-mcp](https://github.com/KinJih/wanderlog-mcp). It collects everything added on top of upstream [shaikhspeare/wanderlog-mcp](https://github.com/shaikhspeare/wanderlog-mcp) 0.3.2.

### Security

- The HTTP transport no longer accepts the Wanderlog cookie in the `?token=` query parameter, which could expose it in access logs, proxies and browser history. Send it in the `Authorization: Bearer` header. Ported from [ajivatthamaka/wanderlog-mcp commit d6fee62](https://github.com/ajivatthamaka/wanderlog-mcp/commit/d6fee62) (MIT, same copyright holder).
- After trimming surrounding whitespace, cookie validation rejects control and non-ASCII characters in `WANDERLOG_COOKIE` and in HTTP bearer tokens, and the error never echoes the value. Ported from [thedebuggedlife/wanderlog-mcp commit fff17b4](https://github.com/thedebuggedlife/wanderlog-mcp/commit/fff17b4) (MIT, same copyright holder), credit to Antonio Vargas.
- Op paths that contain `__proto__`, or any segment that is not a string or number, are rejected with `ot_path_invalid` before any traversal, which closes a prototype-pollution path in ShareDB op handling. Ported from [thedebuggedlife/wanderlog-mcp commit 03deb0d](https://github.com/thedebuggedlife/wanderlog-mcp/commit/03deb0d) (MIT, same copyright holder), credit to Antonio Vargas.

### Added

- Flight and itinerary tools from u8cat (Zichen Zhang), who also added `refresh` to `wanderlog_get_trip`:
  - `wanderlog_add_flight` creates a leg in the Flights section from its flight code, airline name, IATA airport codes, and times. `wanderlog_edit_flight` changes a leg's times in place. Select by route when legs share a flight number.
  - `wanderlog_add_place` and `wanderlog_add_note` support a 1-based `position` or placement `before` or `after` another block. For notes, the target can be a place, reservation, or another note. When only a relative target is given, the note goes into that block's day.
  - `wanderlog_annotate_place` accepts `append_note` to add text while preserving the existing note and its formatting.
  - `wanderlog_move_block` moves notes and accepts them as `before` or `after` targets. Refer to a note as `"note: <part of its text>"`. When text repeats, the match is narrowed to the other block's day.
  - `wanderlog_get_block_json` shows stored fields for an individual block, such as a flight, hotel, or place, that `wanderlog_get_trip` does not display. Internal IDs are removed.
- Custom-list matching, list creation and discovery (`list_sections`), "in <list>" place references, and batch place moves, from markmace ([upstream PR #106](https://github.com/shaikhspeare/wanderlog-mcp/pull/106)).
- Documentation that identifies the project as a community fork and how to install it from GitHub.
- `CONTRIBUTING.md`, `SECURITY.md` and this changelog.
- `wanderlog_add_checklist_item` appends items to an existing checklist ([PR #14](https://github.com/KinJih/wanderlog-mcp/pull/14)).
- `wanderlog_edit_note` accepts optional `section`, `checklist` and `target` filters. `target` is one of `note`, `place_note`, `checklist_title` or `checklist_item`, so a list title can be edited without matching place notes that have the same text ([PR #14](https://github.com/KinJih/wanderlog-mcp/pull/14)).

### Changed

- Use `overnight: true` in `wanderlog_add_place` or `wanderlog_annotate_place` for places that run past midnight. Enter the actual arrival date for flights. On flight adds and edits, use `allow_local_time_reversal: true` only when time zones make the local arrival appear at or before departure. The reversal is bounded by the time zone span.
- The WebSocket handshake, subscribe and submit deadline defaults to 30 seconds instead of 10 and is configurable via `WANDERLOG_WS_TIMEOUT_MS` (up to 10 minutes). A cold `wanderlog_get_trip` read waits for the live subscription (upstream PR #93 is deferred).
- Stored place timestamps are compared using their displayed clock.
- GitHub Actions are pinned to full commit SHAs, with the version in a comment.
- Dependency updates via Dependabot, including `ws` 8.23.2.
- Dependabot ignores TypeScript major-version updates, because TypeScript 7 breaks installs with the current typescript-eslint (ERESOLVE).

### Fixed

- `add_place` submits all destinations and fields atomically, including a new custom list together with its first place. Blank section references are rejected before lookup, and place destination rules also apply to inferred sections.
- Rate-limit retries stop when the trip version changes.
- HTTP contexts are evicted only after their active requests finish.
- Custom-list lifecycle operations reject duplicate or ambiguous section headings instead of silently changing the first match.
- A failed startup authentication probe gets one shared retry on the first tool call, so valid sessions can recover from a transient network or proxy error without restarting the server.
- The `note` parameter of `wanderlog_annotate_place` replaces the existing note, including notes containing images, instead of appending to it.
- Place lookups skip autocomplete entries without a place ID, so a missing ID ahead of a valid result no longer causes a "Place not found" error when adding places, hotels, journal stops, or transit endpoints. `wanderlog_search_places` also omits those entries instead of listing them as `undefined`.

## [0.3.2] - upstream baseline

Upstream bumped `package.json` to 0.3.2 but never tagged it. Highlights of upstream work up to this point: trip forwarding email, expense tools, hotel search, travel journals, transit and car-rental bookings, custom sections with notes and checklists, `wanderlog_set_checklist_item`, Markdown note formatting, itinerary block reordering, place selection by `place_id`, and tools to move places and reorder places and lists. See the [upstream releases](https://github.com/shaikhspeare/wanderlog-mcp/releases) for earlier history.

- `wanderlog_search_hotels` searches Wanderlog's hotel aggregator across Airbnb, Expedia, Google, and Kayak. It returns ranked offers with per-vendor price comparisons and exposes available filters without requiring internal enum values.
- `wanderlog_add_place` accepts an optional `place_id`, so the detailed output of `wanderlog_search_places` can select the exact branch or city.
- Place and custom-list ordering tools support explicit 1-based positions with bounds validation.
- `wanderlog_move_place` moves places between custom lists and itinerary days while preserving their metadata.

## 0.3.1

### Fixed

- Wanderlog rate-limits rapid edits — burst mutations (an LLM building a full itinerary) now retry automatically with backoff instead of failing with an opaque "Submit op timeout".
- Rate-limit rejections that can't be retried surface as a clear error instead of a 10-second hang.
- New day sections created by `wanderlog_update_trip_dates` now match Wanderlog's native section shape exactly.

## 0.3.0

### Added

- `wanderlog_search_guides` + `wanderlog_get_guide` — discover and read user-written Wanderlog travel guides. The LLM can ask "what guides exist for Vietnam?" and pull full itineraries to use as inspiration.
- `wanderlog_remove_note` — remove standalone note blocks by natural-language reference.
- `wanderlog_edit_note` — find-and-replace across note blocks, place annotations, and checklist titles/items.

### Fixed

- Detailed mode no longer truncates place notes or note blocks — guides and itineraries render their full commentary.
- Notes containing embeds no longer render as `[object Object]`; place references now match across hyphen/dash differences (e.g. `"Roppongi Hills - Tokyo City View"`).

## 0.2.0

### Added

- `wanderlog_rename_day` — replace auto-generated day headings (e.g. `"Barcelona"`) with descriptive ones (`"Arrival — Feria de Abril"`). Pass `""` to reset back to the default.

### Changed

- Tools table now documents `wanderlog_annotate_place` and `wanderlog_add_expense` (shipped previously, missing from v0.1.0 docs).

## 0.1.0

### Added

- Full itinerary building: places, notes, hotels, and checklists in a single conversation.
- `wanderlog_search_places` — find real-world places near any destination using Wanderlog's place database.
- `wanderlog_add_note` — interleave transit tips, booking info, and local advice between places.
- `wanderlog_add_checklist` — pre-trip and per-day checklists (visa, currency, timed-entry tickets).
- MCP server instructions injected at startup so Claude builds complete itineraries automatically.
- Startup auth probe — catches expired cookies immediately instead of failing mid-conversation.

[Unreleased]: https://github.com/KinJih/wanderlog-mcp/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/KinJih/wanderlog-mcp/compare/v0.9.0...v1.0.0
[0.9.0]: https://github.com/KinJih/wanderlog-mcp/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/KinJih/wanderlog-mcp/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/KinJih/wanderlog-mcp/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/KinJih/wanderlog-mcp/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/KinJih/wanderlog-mcp/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/KinJih/wanderlog-mcp/releases/tag/v0.4.0
[0.3.2]: https://github.com/shaikhspeare/wanderlog-mcp/releases

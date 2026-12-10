# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.4.0] - 2026-12-10

First release of the community fork, [KinJih/wanderlog-mcp](https://github.com/KinJih/wanderlog-mcp). It collects everything added on top of upstream [shaikhspeare/wanderlog-mcp](https://github.com/shaikhspeare/wanderlog-mcp) 0.3.2.

### Security

- The HTTP transport no longer accepts the Wanderlog cookie in the `?token=` query parameter, which could expose it in access logs, proxies and browser history. Send it in the `Authorization: Bearer` header. Ported from [ajivatthamaka/wanderlog-mcp commit d6fee62](https://github.com/ajivatthamaka/wanderlog-mcp/commit/d6fee62) (MIT, same copyright holder).
- After trimming surrounding whitespace, cookie validation rejects control and non-ASCII characters in `WANDERLOG_COOKIE` and in HTTP bearer tokens, and the error never echoes the value. Ported from [thedebuggedlife/wanderlog-mcp commit fff17b4](https://github.com/thedebuggedlife/wanderlog-mcp/commit/fff17b4) (MIT, same copyright holder), credit to Antonio Vargas.
- Op paths that contain `__proto__`, or any segment that is not a string or number, are rejected with `ot_path_invalid` before any traversal, which closes a prototype-pollution path in ShareDB op handling. Ported from [thedebuggedlife/wanderlog-mcp commit 03deb0d](https://github.com/thedebuggedlife/wanderlog-mcp/commit/03deb0d) (MIT, same copyright holder), credit to Antonio Vargas.

### Added

- Flights, from u8cat (Zichen Zhang): flight creation, plus note and place positioning, `append_note`, note support in `wanderlog_move_block`, and `refresh` on `wanderlog_get_trip`. The fork also added a longer, configurable WebSocket timeout (`WANDERLOG_WS_TIMEOUT_MS`, up to 10 minutes).
- Custom-list matching, list creation and discovery (`list_sections`), "in <list>" place references, and batch place moves, from markmace ([upstream PR #106](https://github.com/shaikhspeare/wanderlog-mcp/pull/106)).
- Documentation that identifies the project as a community fork and how to install it from GitHub.
- `CONTRIBUTING.md`, `SECURITY.md` and this changelog.
- `wanderlog_add_checklist_item` appends items to an existing checklist ([PR #14](https://github.com/KinJih/wanderlog-mcp/pull/14)).
- `wanderlog_edit_note` accepts optional `section`, `checklist` and `target` filters. `target` is one of `note`, `place_note`, `checklist_title` or `checklist_item`, so a list title can be edited without matching place notes that have the same text ([PR #14](https://github.com/KinJih/wanderlog-mcp/pull/14)).

### Changed

- Reversed place times and flight arrivals at or before departure now need explicit intent. Flight local-time reversal is bounded by the time zone span.
- The WebSocket handshake, subscribe and submit deadline defaults to 30 seconds instead of 10. A cold `wanderlog_get_trip` read waits for the live subscription (upstream PR #93 is deferred).
- Stored place timestamps are compared using their displayed clock.
- GitHub Actions are pinned to full commit SHAs, with the version in a comment.
- Dependency updates via Dependabot, including `ws` 8.23.2.
- Dependabot ignores TypeScript major-version updates, because TypeScript 7 breaks installs with the current typescript-eslint (ERESOLVE).

### Fixed

- `add_place` submits all destinations and fields atomically, including a new custom list together with its first place. Blank section references are rejected before lookup, and place destination rules also apply to inferred sections.
- Rate-limit retries stop when the trip version changes.
- HTTP contexts are evicted only after their active requests finish.

## [0.3.2] - upstream baseline

Upstream bumped `package.json` to 0.3.2 but never tagged it. Highlights of upstream work up to this point: trip forwarding email, expense tools, hotel search, travel journals, transit and car-rental bookings, custom sections with notes and checklists, `wanderlog_set_checklist_item`, Markdown note formatting, itinerary block reordering, place selection by `place_id`, and tools to move places and reorder places and lists. See the [upstream releases](https://github.com/shaikhspeare/wanderlog-mcp/releases) for earlier history.

[Unreleased]: https://github.com/KinJih/wanderlog-mcp/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/KinJih/wanderlog-mcp/releases/tag/v0.4.0
[0.3.2]: https://github.com/shaikhspeare/wanderlog-mcp/releases

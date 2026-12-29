# Wanderlog MCP v0.9.0

## Enable itinerary optimization

Set `WANDERLOG_ENABLE_OPTIMIZATION=1` in the MCP server environment and reconnect the client. The tools use your existing Wanderlog session. The scheduling algorithm runs locally without Wanderlog Pro or an additional LLM API key. The stdio server continues to support Codex Cloud HTTP Secrets for REST and ShareDB WebSocket access on Node.js 24.14+.

## Review a read-only proposal

`wanderlog_optimize_itinerary` plans one to seven selected days with up to sixteen existing places. Choose fixed first and last stops, provide visit durations and meal windows, and set daily limits for stop count, active time and walking distance. Timed visits are fixed unless you mark them flexible. You can allow flexible visits to move between selected days. Saved transport bookings with usable times reserve their intervals. Add any missing reservation times as fixed windows.

The proposal compares the saved order and times with the proposed schedule and reports travel time, constraints and trade-offs. Weekly opening hours can include multiple intervals and continue across midnight. Times use minutes from each day's local midnight. Check holiday exceptions, time zones, missing opening hours and incomplete reservation times.

Each plan uses a direction-specific travel matrix. It uses available cached routes and issues at most 15 directions lookups. Legs are identified as known, estimated or missing. Estimates use straight-line distance and assumed speeds, and routes use typical conditions without live traffic. A hard walking-distance limit requires known route distances for walking legs. The search has a fixed budget and reports when it cannot find a feasible schedule or stops at the search limit.

## Apply an approved proposal

A current, feasible preview with pending edits can issue an `approval_token`. Review the exact proposal before calling `wanderlog_apply_itinerary_optimization` with the same inputs and token. The token is single-use, expires in ten minutes, and is bound to the same MCP server process, account, trip, inputs, snapshot version and contents, and planned changes.

Apply saves a local safety backup and checks the live snapshot and REST immediately before sending one ShareDB operation. The operation updates the approved dates, order and times for flexible places while preserving fixed reservations, unselected blocks and other block fields. Verification compares the acknowledged result with REST and a fresh WebSocket subscription. Verified operations use the existing operation history and undo workflow, subject to its eligibility checks.

Pause collaborative editing during apply. The final check rejects observed changes before sending. A change can still arrive after that check and before Wanderlog processes the operation. Wanderlog can accept writes based on stale versions in this window.

| Result | Meaning |
| --- | --- |
| `applied` | The saved trip matched the approved change in REST and the fresh subscription. |
| `stale` | The approval or snapshot failed validation before the operation was sent. Review a new preview. |
| `preflight_failed` | An account, trip or backup check failed before the operation was sent. |
| `rejected` | The transport reported a confirmed rejection. Read the trip and preview again before applying. |
| `unverified` | The write may have landed. Read the trip before retrying, re-previewing or restoring. |

Keep the returned `backup_id` for recovery. An unverified result can include a `concurrent_backup_id` for a concurrent snapshot or `concurrent_backup_failed` if that additional snapshot could not be saved.

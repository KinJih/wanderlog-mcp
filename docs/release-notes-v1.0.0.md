# Wanderlog MCP v1.0.0

This stable release covers one person running the MCP server locally over stdio with their own Wanderlog session. Existing v0.9.0 clients can keep their settings and tool calls. All 81 default tools retain their input schemas. Set `WANDERLOG_ENABLE_OPTIMIZATION=1` to enable the same two optional optimization tools.

## Upgrade from source

Use Node.js 22 or newer. In a fresh checkout of this release, run `npm ci` and `npm run build`. Point your MCP client at `node /absolute/path/to/dist/index.js`, keep `WANDERLOG_COOKIE` in the server environment and reconnect. See the [setup instructions](https://github.com/KinJih/wanderlog-mcp/blob/v1.0.0/README.md#prerequisites).

## What changed

- Concurrent reads of the same trip share an in-flight REST fallback. Reads prefer the live snapshot when it becomes available before REST returns. Writes still require a live WebSocket subscription.
- Tool hints now describe read-only operations, session currency changes during hotel searches, and writes that are unsafe to repeat. Moving or reordering the second occurrence of a place can target a different visit on retry.
- Startup logs omit account names and IDs. Transport diagnostics omit raw response excerpts and private request paths.
- Optimization history is recorded only after REST and a fresh subscription confirm the approved result.

## Recovering from interrupted writes

If creating a trip times out, check `wanderlog_list_trips` before trying again. For an uncertain edit, read the trip with `wanderlog_get_trip` and `refresh: true` before retrying or restoring.

Only `applied` confirms an optimization. A `rejected` response may include `write_outcome` to distinguish a socket that closed before sending (`not_sent`) from an upstream refusal (`rejected`). An `unverified` write may already have been saved. Inspect the trip and retain the backup ID.

## Known limits

Pause concurrent editing during writes. Wanderlog can accept an operation that became stale after the final comparison. The five-second cold-read threshold starts REST fallback and does not bound total read time. Multi-user HTTP hosting, Wanderlog's anonymous access policy and plan eligibility are outside this release's validation scope.

[Full changes since v0.9.0](https://github.com/KinJih/wanderlog-mcp/compare/v0.9.0...v1.0.0)

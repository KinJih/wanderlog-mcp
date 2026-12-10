# llms-install.md

This community fork runs as a local stdio MCP server.

## Install method

Build the fork from GitHub with Node.js 22 or newer.

```bash
git clone https://github.com/KinJih/wanderlog-mcp
cd wanderlog-mcp
npm ci
npm run build
```

Your MCP client launches the server with `node dist/index.js`. In the client examples below, replace `/absolute/path/to/wanderlog-mcp/dist/index.js` with the full path to the built file on your machine.

## Required environment variable

- `WANDERLOG_COOKIE` — your Wanderlog `connect.sid` cookie value from your logged-in browser session

This cookie is sensitive and should be treated like a password.

## Setup summary

1. Log in to https://wanderlog.com in your browser.
2. Open browser DevTools.
3. Find the `connect.sid` cookie for `https://wanderlog.com`.
4. Copy its full value.
5. Configure the MCP client to launch the built server with Node and pass the cookie as `WANDERLOG_COOKIE`.

## Example configuration patterns

### Claude Code

```bash
claude mcp add --env WANDERLOG_COOKIE="s%3A...your value here..." \
  --transport stdio wanderlog-mcp -- node "/absolute/path/to/wanderlog-mcp/dist/index.js"
```

### Claude Desktop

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

### Cursor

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

## Notes for installation agents

- The server speaks stdio MCP and is meant to be launched by an MCP client.
- Do **not** expect useful terminal output when running it directly in a shell.
- If tool calls fail with an auth error, the cookie is expired or incorrect. Capture a fresh `connect.sid` value and update the MCP config.
- Prefer the main `README.md` for full setup, supported clients, troubleshooting, and examples.

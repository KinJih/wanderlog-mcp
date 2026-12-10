# Security policy

## Supported versions

Only the latest release of this fork (and the current `main` branch) receives security fixes.

## Reporting a vulnerability

Please report vulnerabilities privately. Do not open a public issue or pull request that describes one.

1. Go to the [Security tab](https://github.com/KinJih/wanderlog-mcp/security) of this repository.
2. Choose **Report a vulnerability** to open a private GitHub security advisory.
3. Describe what you found, how to reproduce it, and what it affects.

If the button is not available, message [@KinJih](https://github.com/KinJih) through GitHub and ask for a private channel. Share no details in public.

Never include a real `connect.sid` cookie, a `WANDERLOG_COOKIE` value, or other credentials in a report. Redact them.

This is a community-maintained project, so response times are best effort. Reports about the upstream project belong in [shaikhspeare/wanderlog-mcp](https://github.com/shaikhspeare/wanderlog-mcp). Problems in Wanderlog itself belong with Wanderlog.

## What counts as a vulnerability here

- The cookie leaking into logs, error messages, tool output, URLs or files.
- Ways to read or modify trips that the cookie's owner did not ask for, such as prompt injection through trip content that triggers writes.
- Dependency vulnerabilities that affect a default install.

## Handling your cookie

The `connect.sid` cookie grants full access to your Wanderlog account. Keep it only in your MCP client config or a `.env` file (which is gitignored). The HTTP transport accepts it only in the `Authorization: Bearer` header, never in the URL. To revoke a leaked cookie, log out of wanderlog.com and, if you cannot confirm the old session is dead, change your Wanderlog password.

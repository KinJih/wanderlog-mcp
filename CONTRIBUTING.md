# Contributing

Thanks for helping with this community fork of [shaikhspeare/wanderlog-mcp](https://github.com/shaikhspeare/wanderlog-mcp). Pull requests are welcome.

## Setup

Use a current release of Node 22, 24 or 26 (CI runs all three).

```bash
git clone https://github.com/KinJih/wanderlog-mcp
cd wanderlog-mcp
npm ci
```

## Before you open a pull request

Run the checks CI runs (CI also runs `npm audit signatures` and collects coverage):

```bash
npm run format:check
npm run lint
npm run typecheck
npm run build
npm run test
```

`npm run format` fixes formatting. `npm run test` runs the unit tests, which use mocks and never touch Wanderlog. Integration tests (`npm run test:integration`) call the real Wanderlog API with your own cookie. Most create a throwaway trip and delete it afterwards. Read `.env.example` first, and run them only against an account you are happy to test with.

## Guidelines

- Keep a pull request to one change. Add or update tests for it.
- Fill in the pull request template. CI rejects an empty Summary or Test plan.
- Tool descriptions, parameter docs and error messages are prompts that other agents read. Say so in the pull request when you change one.
- Never log or return the cookie, and never commit a `.env` file or a real cookie. See [SECURITY.md](SECURITY.md).
- All edits to an existing trip go through `submitOp` in `src/tools/shared.ts`. Do not call `ShareDBClient.submit()` from a tool.
- Use conventional commit prefixes such as `fix:`, `feat:`, `docs:`, `test:` and `ci:`. Add a line to the Unreleased section of [CHANGELOG.md](CHANGELOG.md) for any user-visible change.
- When you port code from another fork, check its license first, keep its copyright notice, and credit the author in the commit message and the changelog.
- Pin any new GitHub Action to a full commit SHA with the version in a comment.

## Reporting bugs and security issues

Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md). Do not post cookies in any report.

By contributing you agree that your contribution is licensed under the [MIT License](LICENSE).

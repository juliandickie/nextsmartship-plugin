# nextsmartship-plugin

A Claude Code plugin for the NextSmartShip Open API. It is a zero-dependency Node command (`scripts/nss`) and one skill. This repo is public, so never commit an account name, order, address or credential.

## Layout

- `lib/api.mjs` - accounts, sign-in, requests, retries, and the duplicate check.
- `lib/bulk.mjs` - the CSV rules and the four bulk steps.
- `lib/cli.mjs` - the `OPS` table (one line for each endpoint, named after its operationId) and argument handling.
- `test/mock.js` - a stand-in for the API that keeps state. Update it when the real API turns out to differ.

## Decisions to keep

- **No MCP server.** The API has no hosted one, and a command also works in scripts.
- **No default account.** See `pickAccount`.
- **Writes are never retried,** except after a 401, which the API refuses before it does anything.
- **`findOrder` looks up the reference number over all time.** The API blocks a repeat only while the first order is active, and its list covers only six months by default.
- **The tool lives in `scripts/`, not `bin/`,** because claude.ai refuses plugins that have a `bin/` folder.
- **One order at a time.** Parallel submits would make a stopped run harder to report.

## New API version

Compare https://docs.nextsmartship.com/2026-07-01-en.yaml with the `OPS` table, and read its changelog. The version is one constant in `lib/api.mjs`.

## Release

Run `npm test` and `claude plugin validate .`. The version is in `.claude-plugin/plugin.json`, with its notes in `CHANGELOG.md`.

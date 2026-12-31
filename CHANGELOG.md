# Changelog

## Unreleased

- A list that gives fewer orders than it counts is an error. Before, an order could look new and be created a second time.
- `bulk-create` says `unknown` when the answer has no order number. It said `created`.
- A redirect on a change is an error. The change was never sent, and it could read as a success.
- A blank filter is refused, because it would list every order. So is a filter given twice.

## 0.1.0

First version.

- `nss` command with all 26 endpoints of the NextSmartShip Open API 2026-07-01.
- Bulk shipping from a CSV, in four steps (create, quote, fulfill, status).
- Several accounts, with no default.
- One skill, `nextsmartship`.

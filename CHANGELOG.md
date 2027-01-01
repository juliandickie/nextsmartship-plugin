# Changelog

## Unreleased

- A list that gives fewer orders than it counts is an error. Before, an order could look new and be created a second time.
- `bulk-create` says `unknown` when the answer has no order number. It said `created`.
- A change that gets a redirect, or any other answer that is not a clear yes or no, is `unknown`.
  The parcel may be on its way.
- A shipping option without a price is never picked and never submitted. It counted as USD 0.00,
  so it won as the cheapest.
- The lookup before every order stops when the API gives no count, or answers with another order.
- `create-order` refuses a blank reference number, trims it, and says when the answer has no order
  number.
- `--all` stops when a list changes while it is read, because a record can then be read twice or
  not at all.
- The client secret goes to no other host, and never shows in an error. A `--data` file that is
  not UTF-8 is refused, because it prints damaged names on the parcel.
- A blank filter is refused, because it would list every order. So is a filter given twice.

## 0.1.0

First version.

- `nss` command with all 26 endpoints of the NextSmartShip Open API 2026-07-01.
- Bulk shipping from a CSV, in four steps (create, quote, fulfill, status).
- Several accounts, with no default.
- One skill, `nextsmartship`.

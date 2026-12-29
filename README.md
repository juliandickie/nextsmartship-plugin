# NextSmartShip plugin for Claude Code

Ship orders through [NextSmartShip](https://www.nextsmartship.com) by asking Claude. Give it a spreadsheet of addresses, see what each parcel will cost, approve the total, and get the tracking numbers back. It also reaches every other part of the NextSmartShip Open API (version 2026-07-01), including products, stock, warehouses, tracking, fees, billing and webhooks.

This is an independent open source project. NextSmartShip does not make it or support it.

## What you need

- A NextSmartShip account, and an API credential from its owner.
- [Node.js](https://nodejs.org) 22 or later. There is nothing else to install.

## Install

In Claude Code, run these two commands.

```
/plugin marketplace add juliandickie/nextsmartship-plugin
```

```
/plugin install nextsmartship@nextsmartship-plugin
```

## Connect your account

1. In the NextSmartShip web app, open **Settings**, then **API Credentials**, and create a credential.
2. Ask Claude to "set up NextSmartShip". It gives you a command to run in your own terminal.
3. Paste the client ID and the client secret when the command asks. The secret does not show on screen, and it never goes through the chat.

The credentials are tested, then saved in `~/.config/nextsmartship/accounts.json`, which only your user account can read.

**Several businesses or clients.** Run the setup command once for each, with a different name. Once two are saved, the plugin insists on a named account for every command. There is no default, because a wrong guess would ship from the wrong business and charge the wrong wallet.

**Scripts and servers.** Set `NEXTSMARTSHIP_CLIENT_ID` and `NEXTSMARTSHIP_CLIENT_SECRET` instead. This also works with secret managers that fill in environment variables. If accounts are saved on the same machine too, add `--account environment`.

## Things to ask

- "Ship these 40 giveaway bottles from the spreadsheet, cheapest option."
- "What would it cost to send this order to Malaysia?"
- "Which orders are on hold, and why?"
- "How much stock do we have in each warehouse?"
- "Get me the tracking numbers for last week's orders."
- "What did we pay in freight in November?"

## How it protects you

- **Nothing changes without a yes.** Every command that changes something is a dry run until `--yes` is added.
- **No parcel ships twice.** Each order is looked up by its reference number first. The API itself allows a reference number to be used again once the first order has shipped.
- **A price check before you pay.** Just before a bulk submit, the tool checks every fee again, and refuses any order that now costs more than you approved. If the wallet cannot cover the whole file, nothing is submitted. The fees are NextSmartShip's estimates, so the final charge can differ. `get-order-fees` shows it after shipping.
- **Bad addresses stop early.** The spreadsheet is checked before anything is sent. That includes phone and order numbers that a spreadsheet rounded, and postcodes that lost a leading zero in 17 countries, such as the US, Australia, New Zealand and Germany. If you correct an address after its order was created, the tool tells you and will not quote the old one.
- **Lost answers are not repeated.** If the connection drops or the server fails during a change, the tool says that the result is unknown instead of trying again.

## Use it without Claude

The tool is a plain command, so a script or a scheduled job can run it.

```bash
scripts/nss help
```

The bulk commands take a CSV like [this template](skills/nextsmartship/orders-template.csv).

```bash
scripts/nss bulk-create orders.csv --yes
```

```bash
scripts/nss bulk-quote orders.csv > quotes.csv
```

```bash
scripts/nss bulk-fulfill quotes.csv --yes
```

```bash
scripts/nss bulk-status orders.csv
```

Results print as CSV or JSON, messages go to stderr, and the exit code is 1 if anything failed.

## Limits

- The API has no test mode, so every account is live.
- The API cannot book stock into a warehouse, handle returns, or list the countries it ships to.
- The plugin runs when you ask it to. To sync a store's orders all day, use NextSmartShip's own store connections, or call the tool from your own scheduled job.

## Development

```bash
npm test
```

The tests run against a small copy of the API in `test/mock.js`, so they need no account and no network.

## License

MIT

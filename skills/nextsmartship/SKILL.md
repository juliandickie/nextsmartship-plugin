---
name: nextsmartship
description: Run NextSmartShip (NSS) fulfillment through its Open API. Use when the user wants to ship orders or giveaways from NextSmartShip, ship a spreadsheet of addresses, get shipping quotes, check whether a country can be shipped to, find tracking numbers, check stock, warehouses, wallet balance or fees, create or edit products, cancel or fix an order that is on hold, manage webhooks, or set up a NextSmartShip account.
---

# NextSmartShip

Everything goes through one command, `"${CLAUDE_PLUGIN_ROOT}/scripts/nss"`, written as `nss` below. `nss help` lists every command. The full field reference is at https://docs.nextsmartship.com, and its raw spec is https://docs.nextsmartship.com/2026-07-01-en.yaml.

## Rules

1. **There is no sandbox.** Every account is live, and submitting fulfillment charges the wallet and ships real parcels.
2. **A command that changes anything is a dry run until you add `--yes`.** Show the user the dry run and get a clear yes before you add it. A yes to creating orders is not a yes to submitting them.
3. **Before `bulk-fulfill --yes`, tell the user** the account, the number of parcels, the total in USD, the wallet balance, and every order that will not ship.
4. **If the tool asks for an account, ask the user which one** unless they have said. Then pass `--account <name>` every time. Never guess from the folder or the product.
5. **Never ask for the client secret in chat,** and never print the accounts file.
6. **Keep address files out of git.** They hold customers' names, phones and addresses.

## Set up an account

1. The account owner opens OMS (the NextSmartShip web app), then **Settings, API Credentials**, and creates a credential.
2. Give the user this command with the real path filled in, to run in their own terminal. It asks for the ID and the secret, tests them, and saves them.

   ```bash
   "${CLAUDE_PLUGIN_ROOT}/scripts/nss" setup <account-name>
   ```

   In Windows PowerShell, put `node` in front of it.

3. Run `nss list-warehouses` and `nss get-balance` to prove that it works.

## Ship a spreadsheet of orders

Start from [orders-template.csv](orders-template.csv). Each row is one product for one recipient. An order with several products uses several rows with the same `reference_number` and the same address.

**Required columns:** `reference_number`, `first_name`, `last_name`, `phone`, `country_code`, `city`, `zip`, `address1`, `sku`, `qty`.

**Optional columns:** `company`, `email`, `state_code`, `address2`, `warehouse_id`, `note`, `tags`, and the tax and ID columns below.

`reference_number` is what stops a parcel shipping twice, so use the store's own order number and never invent a new one for a retry.

1. **Create.** `nss bulk-create orders.csv`, then again with `--yes`. This makes `open` orders that do not ship yet. The API accepts orders with no stock.
2. **Quote.** `nss bulk-quote orders.csv > quotes.csv`. This picks the cheapest option for each order, or the quickest with `--pick fastest`. It needs stock in the warehouse. The quickest can cost many times more for a day or two, so before you use it, show the user every option for one order with `get-shipping-options`. A route with `DDU` in its name leaves any import duty for the recipient to pay.
3. **Get approval.** Show the total, and any order with no option.
4. **Submit.** `nss bulk-fulfill quotes.csv`, then again with `--yes`. It refuses any order whose fee is now above the quote, and submits nothing if the wallet cannot cover the file.
5. **Track.** Wait 5 minutes, then `nss bulk-status orders.csv`. `scheduled` means that the tracking number is ready.

The CSV prints only at the end, so for more than about 100 orders allow a long timeout or run it in the background. If a run is cut off, run the same command again. Every step looks up each `reference_number` first and skips what is done.

Read the `result` of every row, and report each one that is not a success.

- **`failed`** did not happen. The `note` says why. `not tried` means that the run stopped early, so run the same command again.
- **`unknown`** may have happened. Run `bulk-status` before you say anything about that parcel.
- **`differs`** means that the order was created earlier with another address, product or warehouse, and the saved version is what would ship. Show the user the difference. If the file is right, change the order with `update-order`. Clearing `warehouse_id`, a seller tax number or a Brazilian ID in the file does not show as a difference, because the platform can fill those in, so use `update-order` for that too. If the saved order is right, correct the file.
- **`replaces cancelled order`** in a note means that this order was cancelled before. Ask the user whether they still want it, and remove the row if they do not.

For a product with special customs details, use `nss create-order --data` for that order.

## Tax and ID numbers

Some countries need one. Add a column named after the key, and fill it only for the rows that need it.

| Recipient country | Column | Whose number |
|---|---|---|
| EU countries | `TAX_CREDENTIAL_IOSS` | Seller |
| Norway | `TAX_CREDENTIAL_NO` | Seller |
| Singapore | `TAX_CREDENTIAL_SG` | Seller |
| Brazil, Chile, Mexico, South Korea, Taiwan, Turkey, Russia, South Africa | `SHIPPING_CREDENTIAL_` plus `BR`, `CL`, `MX`, `KR`, `TW`, `TR`, `RU` or `ZA` | Recipient |
| Saudi Arabia | `TAX_CREDENTIAL_VAT` and `SHIPPING_SHORT_ADDRESS_SA` | Seller, recipient |
| Germany, optional | `SHIPPING_HOUSE_NUMBER_DE` | Recipient |
| Any other country, if a seller tax number applies | `TAX_CREDENTIAL_VAT` | Seller |

The seller's default numbers can also be saved in OMS under **Order Rules, Tax number and Recipient phone**, and then new orders pick them up without a column. This works for the UK, EU countries, Norway and Brazil only. Never make up a number. Ask the user.

## Order statuses

`open`, then `requested` (getting a tracking number), `scheduled` (tracking ready), `fulfilling` (being packed), `partially_fulfilled`, `fulfilled` (all shipped).

- **`on_hold`** means that no tracking number could be made. Read `hold_reason`, fix the order with `update-order`, then quote and submit it again.
- **`cancel-order`** works up to `fulfilling`. During `fulfilling` the answer is `cancelling`, which is only a request, so check the order again. If it says `fulfilled`, the parcel shipped.

## Things that catch people out

- **"Can it ship to this country?"** has no endpoint. The shipping estimator in OMS answers it without an order, so suggest that first. Otherwise create a test order, run `get-shipping-options`, then cancel the order unless the user wants to ship it. It needs stock to answer, and creating and cancelling it still need the user's yes.
- **`fulfill-order`** needs `get-shipping-options` first, and takes `{"route_id": 15, "channel_id": 492}` from that answer. Unlike `bulk-fulfill`, it does not check the price again.
- **`list-orders`** shows only the last six months unless you pass `--created_after` or `--created_before`.
- **`update-order`** replaces each field that you send as a whole. Send the complete `recipient`, `items` or `localized_fields`, not only the part that changed. Everything except `tags` can change only while the order is `open` or `on_hold`.
- **`create-product`** needs `sku`, `barcode`, `name`, `attribute`, `packaging` and `customs`. `customs` needs `name_en`, `name_zh` (in Chinese), `hs_code`, and `declared_values` with one `US` and one `OTHER` entry. Get the HS code and the values from the user. A warehouse marks a product `rejected` when it wants more, such as `images`, `estimated` or `customs.material`, and that blocks sending stock there, not ordering.
- **Tracking events** come oldest first, with local time offsets, although the docs say newest first and UTC. Use `delivery_status` for the current state, and sort by `occurred_at` before you quote the latest event.
- **Order numbers have 19 digits,** and a spreadsheet rounds them. Do not open `quotes.csv` in a spreadsheet and save it. A rounded number fails as not found.
- **Sizes are in millimeters and weights in grams.** Fees are in USD.
- **`get-order-fees`** gives the real charges after shipping. The quote is an estimate.
- **Webhooks** send only `order.shipped`. The user needs their own HTTPS address to receive it. The header `X-Nss-Signature` is Base64 of HMAC-SHA256 of the raw body, keyed with the client secret.

## What the API cannot do

Sending stock to a warehouse (inbound orders), returns, and activating a new warehouse happen in OMS or through the account manager. A store on a platform that NextSmartShip connects to directly, such as Shopify or WooCommerce, can sync its orders there without this plugin.

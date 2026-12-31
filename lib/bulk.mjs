import { NssError, UNCERTAIN } from './api.mjs';
import { parseCsv } from './csv.mjs';

const RECIPIENT = ['first_name', 'last_name', 'company', 'phone', 'email', 'country_code', 'state_code', 'city', 'zip', 'address1', 'address2'];
const REQUIRED = ['reference_number', 'first_name', 'last_name', 'phone', 'country_code', 'city', 'zip', 'address1', 'sku', 'qty'];
const COLUMNS = [...new Set([...REQUIRED, ...RECIPIENT, 'warehouse_id', 'note', 'tags'])];
const LOCALIZED = /^(tax_credential|shipping_credential|shipping_short_address|shipping_house_number)_/;
// Spreadsheets drop leading zeros (02139 becomes 2139), and the parcel then goes astray. These
// are countries where a postcode can start with 0, and how many digits it has.
const ZIP_DIGITS = { AU: 4, DK: 4, NO: 4, NZ: 4, DE: 5, ES: 5, FI: 5, FR: 5, IT: 5, KR: 5, MX: 5, MY: 5, TR: 5, US: 5, SG: 6, JP: 7, BR: 8 };
const ROUNDED = /^\d(\.\d+)?E\+\d+$/i;

function readRows(text) {
  if (text.includes('\uFFFD')) throw new NssError('CSV: the file is not UTF-8, so accented names would print wrongly. Save it again as "CSV UTF-8".');
  let records;
  try { records = parseCsv(text); } catch (error) { throw new NssError(`CSV: ${error.message}`); }
  if (records.length < 2) throw new NssError('CSV: the file needs a header row and at least one order');
  const header = records.shift().fields.map((h) => h.toLowerCase());
  const uneven = records.filter((r) => r.fields.length !== header.length);
  if (uneven.length) throw new NssError(`CSV: line ${uneven.map((r) => r.line).join(', ')} does not have ${header.length} columns. Put a value that contains a comma inside double quotes.`);
  return { header, rows: records.map((r) => ({ line: r.line, ...Object.fromEntries(header.map((h, i) => [h, r.fields[i]])) })) };
}

// Several rows with one reference_number are one order with several products. The API ignores letter
// case in it, so ab1 and AB1 for two customers is an error here.
export function readOrders(text) {
  const { header, rows } = readRows(text);
  const problems = [];
  const missing = REQUIRED.filter((c) => !header.includes(c));
  const unknown = header.filter((c) => !COLUMNS.includes(c) && !LOCALIZED.test(c));
  if (missing.length) problems.push(`missing columns: ${missing.join(', ')}`);
  if (unknown.length) problems.push(`unknown columns: ${unknown.join(', ') || '(blank)'}`);
  if (new Set(header).size !== header.length) problems.push('a column name appears twice');
  if (problems.length) throw new NssError(`CSV: ${problems.join('; ')}`);

  const orders = new Map();
  for (const row of rows) {
    const bad = (message) => problems.push(`line ${row.line} (${row.reference_number || 'no reference'}): ${message}`);
    const blank = REQUIRED.filter((c) => !row[c]);
    if (blank.length) { bad(`${blank.join(', ')} is blank`); continue; }
    row.country_code = row.country_code.toUpperCase();
    if (!/^[A-Z]{2}$/.test(row.country_code)) bad(`country_code "${row.country_code}" is not a 2-letter code`);
    if (/^\d+$/.test(row.zip) && row.zip.length < ZIP_DIGITS[row.country_code]) bad(`zip "${row.zip}" is too short for ${row.country_code} (a spreadsheet may have dropped a leading zero)`);
    for (const c of ['reference_number', 'phone']) if (ROUNDED.test(row[c])) bad(`${c} "${row[c]}" was turned into a rounded number by a spreadsheet`);
    if (!/^[1-9]\d*$/.test(row.qty)) bad(`qty "${row.qty}" is not a whole number above 0`);
    if (row.warehouse_id && !/^\d+$/.test(row.warehouse_id)) bad(`warehouse_id "${row.warehouse_id}" is not a number`);

    const order = {
      reference_number: row.reference_number,
      recipient: Object.fromEntries(RECIPIENT.filter((c) => row[c]).map((c) => [c, row[c]])),
      items: [],
    };
    if (row.warehouse_id) order.warehouse_id = Number(row.warehouse_id);
    if (row.note) order.note = row.note;
    if (row.tags) order.tags = row.tags.split(',').map((t) => t.trim()).filter(Boolean);
    const localized = header.filter((c) => LOCALIZED.test(c) && row[c]);
    if (localized.length) order.localized_fields = localized.map((c) => ({ key: c.toUpperCase(), value: row[c] }));

    const first = orders.get(plain(row.reference_number));
    if (first && JSON.stringify({ ...first, items: [] }) !== JSON.stringify(order)) bad('the other columns differ from the first row with this reference_number');
    const target = first ?? order;
    if (target.items.some((item) => item.sku === row.sku)) bad(`sku ${row.sku} is already in this order. Use qty for more than one.`);
    target.items.push({ sku: row.sku, qty: Number(row.qty) });
    orders.set(plain(row.reference_number), target);
  }
  if (problems.length) throw new NssError(`CSV: nothing was sent. Fix these ${problems.length} problems:\n${problems.join('\n')}`);
  return [...orders.values()];
}

const readReferences = (text) => {
  const { header, rows } = readRows(text);
  if (!header.includes('reference_number')) throw new NssError('CSV: missing column: reference_number');
  const blank = rows.filter((r) => !r.reference_number).map((r) => r.line);
  if (blank.length) throw new NssError(`CSV: reference_number is blank on line ${blank.join(', ')}`);
  return [...new Set(rows.map((r) => r.reference_number))];
};

const dollars = (n) => Number(n).toFixed(2);

// One order that fails must not hide what happened to the others, so each gets its own row. If
// the connection or the sign-in goes, the run stops, because each order could wait 90 seconds. It
// still reports every order when changes were being made, and is one plain error when none were.
// shortcut: one order at a time, about 0.3 seconds for each call. Read in parallel if files pass 500 orders.
async function eachRow(items, changes, base, work) {
  const rows = [];
  let stopped = false;
  for (const item of items) {
    const row = base(item);
    try {
      Object.assign(row, stopped ? { result: 'failed', note: 'not tried, because the run stopped at an earlier order' } : await work(item, row));
    } catch (error) {
      if (error.stop && !error.uncertain && !(changes && rows.length)) throw error;
      stopped = Boolean(error.stop);
      Object.assign(row, { result: error.uncertain ? 'unknown' : 'failed', note: error.message });
    }
    rows.push(row);
  }
  return rows;
}

const plain = (value) => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

// An order that exists is not changed by a corrected file, so the old address would ship. Tags
// are not compared, because the platform adds its own. Clearing warehouse_id, a seller tax number or a
// Brazilian ID cannot be seen, because the platform fills those in by itself.
function differences(order, saved) {
  const comparable = (column, value) => (column === 'phone' ? String(value ?? '').replace(/\D/g, '') : plain(value));
  const contents = (items) => (items ?? []).map((i) => `${i.qty} ${plain(i.sku)}`).sort().join();
  const found = RECIPIENT.filter((c) => comparable(c, order.recipient[c]) !== comparable(c, saved.recipient?.[c]));
  if (contents(order.items) !== contents(saved.items)) found.push('items');
  if (plain(order.note) !== plain(saved.note)) found.push('note');
  if (order.warehouse_id && order.warehouse_id !== saved.warehouse_id) found.push('warehouse_id');
  for (const { key, value } of order.localized_fields ?? []) {
    if (plain(value) !== plain(saved.localized_fields?.find((f) => f.key === key)?.value)) found.push(key);
  }
  for (const { key } of saved.localized_fields ?? []) {
    if (/^SHIPPING_(?!CREDENTIAL_BR)/.test(key) && !order.localized_fields?.some((f) => f.key === key)) found.push(key);
  }
  return found.length ? { result: 'differs', note: `the saved order is ${saved.status} and has a different ${found.join(', ')}` } : null;
}

export const CREATE_COLUMNS = ['reference_number', 'country_code', 'result', 'order_number', 'note'];
export async function bulkCreate(client, text, { yes }) {
  const rows = await eachRow(readOrders(text), yes, (o) => ({ reference_number: o.reference_number, country_code: o.recipient.country_code }), async (order) => {
    const { live, cancelled } = await client.findOrder(order.reference_number);
    if (live) return { order_number: live.order_number, ...(differences(order, live) ?? { result: 'exists', note: live.status }) };
    const note = cancelled && `replaces cancelled order ${cancelled.order_number}`;
    if (!yes) return { result: 'would create', note };
    const { data } = await client.call('POST', '/orders', { body: order });
    if (!data?.order_number) throw new NssError(`The answer has no order number. ${UNCERTAIN}`, { uncertain: true });
    return { result: 'created', order_number: data.order_number, note };
  });
  return { rows, summary: [] };
}

const onRoute = (options, { route_id, channel_id }) => (options ?? []).filter((o) => String(o.route_id) === String(route_id) && String(o.channel_id) === String(channel_id));
const SHARED_ROUTE = { result: 'failed', note: 'more than one warehouse offers this route, and the API cannot be told which to use. Set warehouse_id on the order, then quote again.' };

// NaN when there is no price. Number() alone makes 0 of an empty one, and it would win as the cheapest.
const price = (option) => Number(option.estimated_fee?.total || (option.estimated_fee?.total === 0 ? 0 : NaN));

const PICK = {
  cheapest: (a, b) => price(a) - price(b) || a.max_transit_days - b.max_transit_days,
  fastest: (a, b) => a.max_transit_days - b.max_transit_days || price(a) - price(b),
};

export const QUOTE_COLUMNS = ['reference_number', 'country_code', 'result', 'order_number', 'warehouse_id', 'route_id', 'channel_id', 'route', 'days', 'fee_usd', 'note'];
export async function bulkQuote(client, text, { pick = 'cheapest' }) {
  if (!Object.hasOwn(PICK, pick)) throw new NssError('--pick must be cheapest or fastest');
  const rows = await eachRow(readOrders(text), false, (o) => ({ reference_number: o.reference_number, country_code: o.recipient.country_code }), async (wanted, row) => {
    const { live, cancelled } = await client.findOrder(wanted.reference_number);
    const order = live ?? cancelled;
    if (!order) return { result: 'failed', note: 'no order has this reference_number. Run bulk-create first.' };
    row.order_number = order.order_number;
    if (!['open', 'on_hold'].includes(order.status)) return { result: 'skipped', note: `already ${order.status}` };
    const changed = differences(wanted, order);
    if (changed) return changed;
    const { data } = await client.call('GET', `/orders/${encodeURIComponent(order.order_number)}/shipping-options`);
    const options = data.options ?? [];
    const [best] = options.filter((o) => price(o) >= 0).toSorted(PICK[pick]);
    if (!best) return { result: 'failed', note: options.length ? 'no shipping option has a price' : 'no shipping option for this destination' };
    if (onRoute(options, best).length > 1) return SHARED_ROUTE;
    return {
      result: 'quoted', warehouse_id: best.warehouse_id, route_id: best.route_id, channel_id: best.channel_id, route: best.route_name_en,
      days: `${best.min_transit_days} to ${best.max_transit_days}`, fee_usd: dollars(price(best)), note: `${options.length} options`,
    };
  });
  return { rows, summary: [`total USD ${dollars(rows.reduce((sum, r) => sum + Number(r.fee_usd ?? 0), 0))}`] };
}

export const FULFILL_COLUMNS = ['reference_number', 'result', 'order_number', 'fee_usd', 'note'];
export async function bulkFulfill(client, text, { yes }) {
  const { header, rows: quotes } = readRows(text);
  const missing = ['reference_number', 'order_number', 'warehouse_id', 'route_id', 'channel_id', 'fee_usd'].filter((c) => !header.includes(c));
  if (missing.length) throw new NssError(`CSV: this is not a file from bulk-quote (missing ${missing.join(', ')})`);

  // Check every order and the wallet before the first one is submitted.
  const submitted = new Set();
  const rows = await eachRow(quotes, false, (q) => ({ reference_number: q.reference_number, order_number: q.order_number }), async (quote) => {
    if (!quote.route_id) return { result: 'skipped', note: quote.note || 'not quoted' };
    if (submitted.has(quote.order_number)) return { result: 'skipped', note: 'repeated in this file' };
    submitted.add(quote.order_number);
    const route = `/orders/${encodeURIComponent(quote.order_number)}`;
    const { data: order } = await client.call('GET', route);
    // The API finds abc-1 when the order says ABC-1, so a quote can carry either.
    if (plain(order.reference_number) !== plain(quote.reference_number)) return { result: 'failed', note: 'this order_number belongs to another order. The file was changed after the quote, so quote again.' };
    if (!['open', 'on_hold'].includes(order.status)) return { result: 'skipped', note: `already ${order.status}` };
    const { data } = await client.call('GET', `${route}/shipping-options`);
    const matches = onRoute(data.options, quote);
    if (matches.length > 1) return SHARED_ROUTE;
    const now = matches.find((o) => String(o.warehouse_id) === quote.warehouse_id);
    if (!now) return { result: 'failed', note: 'the quoted option is no longer offered. Quote again.' };
    if (!(price(now) >= 0)) return { result: 'failed', note: 'the quoted option has no price now. Quote again.' };
    const fee_usd = dollars(price(now));
    // Written this way round so that a blank or damaged fee also fails.
    if (!(Number(quote.fee_usd) >= Number(fee_usd))) return { result: 'failed', fee_usd, note: `the fee is now ${fee_usd}, above the quoted ${quote.fee_usd || 'blank'}. Quote again.` };
    return { result: 'would submit', fee_usd, body: { route_id: now.route_id, channel_id: now.channel_id } };
  });

  const ready = rows.filter((r) => r.result === 'would submit');
  const total = Number(dollars(ready.reduce((sum, r) => sum + Number(r.fee_usd), 0)));
  const { data: { available_amount: available } } = await client.call('GET', '/balance');
  if (!(total <= available)) { // a missing balance fails here too
    for (const row of ready) Object.assign(row, { result: 'failed', note: `the balance does not cover the whole file (USD ${dollars(total)}), so nothing was submitted` });
  } else if (yes) {
    await eachRow(ready, true, (row) => row, async (row) => {
      await client.call('POST', `/orders/${encodeURIComponent(row.order_number)}/fulfillments`, { body: row.body });
      return { result: 'submitted' };
    });
  }
  const counted = ready.filter((r) => r.result !== 'failed').reduce((sum, r) => sum + Number(r.fee_usd), 0);
  return { rows, summary: [`total USD ${dollars(counted)}`, `balance before this run USD ${dollars(available)}`] };
}

export const STATUS_COLUMNS = ['reference_number', 'country_code', 'result', 'order_number', 'delivery_status', 'tracking_number', 'tracking_url', 'note'];
export async function bulkStatus(client, text) {
  const rows = await eachRow(readReferences(text), false, (reference_number) => ({ reference_number }), async (reference) => {
    const { live, cancelled } = await client.findOrder(reference);
    const order = live ?? cancelled;
    if (!order) return { result: 'failed', note: 'no order has this reference_number' };
    const join = (key) => (order.packages ?? []).map((p) => p[key]).filter(Boolean).join(' ');
    return {
      result: order.status, order_number: order.order_number, country_code: order.recipient.country_code, note: order.hold_reason,
      delivery_status: join('delivery_status'), tracking_number: join('nss_tracking_number'), tracking_url: join('nss_tracking_url'),
    };
  });
  return { rows, summary: [] };
}

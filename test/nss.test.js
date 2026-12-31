import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { run, OPS } from '../lib/cli.mjs';
import { readAccounts, saveAccount } from '../lib/api.mjs';
import { readOrders } from '../lib/bulk.mjs';
import { parseCsv, toCsv } from '../lib/csv.mjs';
import { startMock } from './mock.js';

const HEADER = 'reference_number,first_name,last_name,phone,country_code,state_code,city,zip,address1,address2,sku,qty';
const row = (ref, over = {}) => Object.values({ ref, first: 'Emily', last: 'Johnson', phone: '+1 212 736 3100', country: 'US', state: 'NY', city: 'New York', zip: '10118', a1: '350 Fifth Ave', a2: '"Suite 2800, East"', sku: 'BOTTLE', qty: '1', ...over }).join(',');
const csv = (...rows) => [HEADER, ...rows].join('\n');

let mock; let dir; let env;
beforeEach(async () => {
  mock = await startMock();
  dir = await mkdtemp(path.join(os.tmpdir(), 'nss-'));
  env = { XDG_CONFIG_HOME: dir };
  io = {};
  await saveAccount('shop', { client_id: 'id', client_secret: 'good' }, env);
});
afterEach(async () => { mock.stop(); await rm(dir, { recursive: true }); });

let io;
async function nss(...argv) {
  const out = []; const err = [];
  const code = await run(argv, { base: mock.base, env, out: (s) => out.push(s), err: (s) => err.push(s), retryMs: 1, ...io });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const file = async (name, text) => { const p = path.join(dir, name); await writeFile(p, text); return p; };
const table = (text) => { const [head, ...rows] = parseCsv(text); return rows.map((r) => Object.fromEntries(head.fields.map((h, i) => [h, r.fields[i]]))); };

test('ships a file from start to finish, and running any step again changes nothing', async () => {
  const orders = await file('orders.csv', csv(row('A1'), row('A2', { country: 'AU', state: 'QLD', zip: '4000' })));

  const dry = await nss('bulk-create', orders);
  assert.deepEqual(table(dry.out).map((r) => r.result), ['would create', 'would create']);
  assert.match(dry.err, /Dry run, nothing was changed/);
  assert.equal(mock.writes().length, 0);

  const created = await nss('bulk-create', orders, '--yes');
  assert.equal(created.code, 0);
  assert.match(created.err, /2 created/);
  assert.equal(mock.orders[0].recipient.address2, 'Suite 2800, East');
  assert.deepEqual(table((await nss('bulk-create', orders, '--yes')).out).map((r) => r.result), ['exists', 'exists']);

  const quote = await nss('bulk-quote', orders);
  assert.match(quote.err, /2 quoted, total USD 20\.00/);
  const quotes = await file('quotes.csv', quote.out);

  const preview = await nss('bulk-fulfill', quotes);
  assert.match(preview.err, /2 would submit, total USD 20\.00, balance before this run USD 500\.00/);
  assert.equal(mock.writes().length, 2);

  assert.match((await nss('bulk-fulfill', quotes, '--yes')).err, /2 submitted/);
  assert.deepEqual(mock.orders[0].bought, { route_id: 15, channel_id: 492 });
  assert.match((await nss('bulk-fulfill', quotes, '--yes')).err, /2 skipped/);
  assert.equal(mock.writes().length, 4);

  Object.assign(mock.orders[0], { status: 'fulfilled', packages: [{ nss_tracking_number: 'NSS1', nss_tracking_url: 'https://t/NSS1', delivery_status: 'in_transit' }] });
  const [first] = table((await nss('bulk-status', orders)).out);
  assert.equal(first.tracking_number, 'NSS1');
  assert.equal(first.result, 'fulfilled');
});

test('an order that already shipped is never created again, though the API would allow it', async () => {
  mock.orders.push({ order_number: 'WK9', reference_number: 'A1', status: 'fulfilled' });
  const result = await nss('bulk-create', await file('o.csv', csv(row('A1'))), '--yes');
  assert.deepEqual([table(result.out)[0].result, table(result.out)[0].order_number], ['differs', 'WK9']);
  const single = await nss('create-order', '--data', '{"reference_number":"A1","items":[]}', '--yes');
  assert.equal(single.code, 1);
  assert.match(single.err, /already has order WK9 \(fulfilled\)/);
  assert.equal(mock.writes().length, 0);
  const lookup = mock.requests.find((r) => r.route === '/orders');
  assert.equal(lookup.query.get('created_after'), '1970-01-01T00:00:00Z');
});

test('a cancelled order frees its reference number', async () => {
  mock.orders.push({ order_number: 'WK9', reference_number: 'A1', status: 'cancelled', recipient: { country_code: 'US' } });
  const orders = await file('o.csv', csv(row('A1')));
  assert.equal(table((await nss('bulk-status', orders)).out)[0].result, 'cancelled');
  assert.match((await nss('bulk-quote', orders)).out, /skipped,WK9,.*already cancelled/);
  assert.match((await nss('bulk-create', orders)).out, /would create,,replaces cancelled order WK9/);
  assert.match((await nss('bulk-create', orders, '--yes')).err, /1 created/);
});

test('a corrected file never ships the old address', async () => {
  await nss('bulk-create', await file('o.csv', csv(row('A1'))), '--yes');
  const same = await file('same.csv', csv(row('A1', { first: 'EMILY', phone: '+12127363100' })));
  assert.match((await nss('bulk-create', same, '--yes')).err, /1 exists/);
  const corrected = await file('fixed.csv', csv(row('A1', { a1: '351 Fifth Ave', qty: '2' })));
  for (const command of ['bulk-create', 'bulk-quote']) {
    const result = await nss(command, corrected);
    assert.equal(result.code, 1);
    assert.match(result.out, /differs,.*the saved order is open and has a different address1, items/);
  }
  const quotes = await file('q.csv', (await nss('bulk-quote', corrected)).out);
  assert.match((await nss('bulk-fulfill', quotes, '--yes')).err, /1 skipped/);
  assert.equal(mock.orders[0].status, 'open');
});

test('one bad order does not hide the others', async () => {
  const result = await nss('bulk-create', await file('o.csv', csv(row('A1', { sku: 'UNKNOWN' }), row('A2'))), '--yes');
  assert.equal(result.code, 1);
  const rows = table(result.out);
  assert.match(rows[0].note, /items\[0\]\.sku: unknown sku/);
  assert.equal(rows[1].result, 'created');
});

test('fulfilling stops when the fee rose, the option went away, or the wallet is short', async () => {
  const orders = await file('o.csv', csv(row('A1'), row('A2')));
  await nss('bulk-create', orders, '--yes');
  const quotes = await file('q.csv', (await nss('bulk-quote', orders)).out);
  const before = mock.writes().length;

  mock.fee = 12;
  assert.match((await nss('bulk-fulfill', quotes, '--yes')).out, /the fee is now 12\.00, above the quoted 10\.00/);
  mock.fee = 10; mock.balance = 19.99;
  assert.match((await nss('bulk-fulfill', quotes, '--yes')).out, /balance does not cover the whole file/);
  mock.balance = undefined;
  assert.match((await nss('bulk-fulfill', quotes, '--yes')).out, /balance does not cover the whole file/);
  mock.balance = 500; mock.options = [];
  assert.match((await nss('bulk-fulfill', quotes, '--yes')).out, /no longer offered/);
  assert.match((await nss('bulk-quote', orders)).out, /no shipping option for this destination/);
  assert.equal(mock.writes().length, before);

  mock.options = null; mock.fee = 8; mock.balance = 16; // a lower fee is fine, and so is a balance that just covers it
  assert.match((await nss('bulk-fulfill', quotes, '--yes')).err, /2 submitted, total USD 16\.00/);
});

test('--pick fastest quotes the quicker route', async () => {
  const orders = await file('o.csv', csv(row('A1')));
  await nss('bulk-create', orders, '--yes');
  assert.equal(table((await nss('bulk-quote', orders, '--pick', 'fastest')).out)[0].route, 'Express');
  assert.match((await nss('bulk-quote', orders, '--pick', 'toString')).err, /--pick must be/);
});

test('reads retry and writes never do', async () => {
  mock.failNext = [{ method: 'GET', route: '/balance', status: 500 }, { method: 'GET', route: '/balance', status: 'drop' }];
  assert.equal((await nss('get-balance')).code, 0);
  assert.equal(mock.requests.filter((r) => r.route === '/balance').length, 3);

  mock.failNext = [{ method: 'POST', route: '/orders', status: 'drop' }];
  const lost = await nss('create-order', '--data', '{"reference_number":"A1","items":[]}', '--yes');
  assert.match(lost.err, /may or may not have happened/);
  assert.equal(mock.writes().length, 1);
});

test('a server error or lost sign-in during a submit still reports every parcel', async () => {
  const orders = await file('o.csv', csv(row('A1'), row('A2'), row('A3')));
  await nss('bulk-create', orders, '--yes');
  const quotes = await file('q.csv', (await nss('bulk-quote', orders)).out);
  mock.failNext = [{ method: 'POST', route: '/orders/WK2/fulfillments', status: 500 }, { method: 'POST', route: '/orders/WK3/fulfillments', status: 'signed out' }];
  const result = await nss('bulk-fulfill', quotes, '--yes');
  assert.equal(result.code, 1);
  assert.deepEqual(table(result.out).map((r) => r.result), ['submitted', 'unknown', 'failed']);
  assert.match(table(result.out)[1].note, /may or may not have happened/);
  assert.match(result.err, /total USD 20\.00/);
});

test('a route that two warehouses share is refused, because the API cannot be told which', async () => {
  const orders = await file('o.csv', csv(row('A1')));
  await nss('bulk-create', orders, '--yes');
  const option = { route_id: 15, channel_id: 492, route_name_en: 'Economic', min_transit_days: 1, max_transit_days: 2 };
  const [first, second] = [{ ...option, warehouse_id: 1, estimated_fee: { total: 5 } }, { ...option, warehouse_id: 2, estimated_fee: { total: 5 } }];
  mock.options = [first];
  const quotes = await file('q.csv', (await nss('bulk-quote', orders)).out);
  mock.options = [second]; // the same route and fee, from another warehouse
  assert.match((await nss('bulk-fulfill', quotes, '--yes')).out, /no longer offered/);
  mock.options = [first, second];
  assert.match((await nss('bulk-quote', orders)).out, /failed,.*more than one warehouse/);
  assert.match((await nss('bulk-fulfill', quotes, '--yes')).out, /more than one warehouse/);
});

test('an expired token is renewed once, for a write as well', async () => {
  mock.orders.push({ order_number: 'WK1', reference_number: 'A1', status: 'open' });
  mock.revoked = true;
  assert.equal((await nss('cancel-order', 'WK1', '--yes')).code, 0);
  assert.equal(mock.orders[0].status, 'cancelled');
  assert.equal(mock.tokens, 2);
});

test('every changing endpoint is a dry run without --yes', async () => {
  const writes = Object.entries(OPS).filter(([name, [method]]) => method !== 'GET' && name !== 'query-trackings');
  assert.equal(writes.length, 10);
  for (const [name, [, route]] of writes) {
    const ids = [...route.matchAll(/\{/g)].map(() => '7');
    const data = ['cancel-order', 'delete-product', 'delete-webhook'].includes(name) ? [] : ['--data', '{"a":1}'];
    const result = await nss(name, ...ids, ...data);
    assert.equal(JSON.parse(result.out).dry_run, true, name);
  }
  assert.equal(mock.requests.length, 0);
});

test('--all reads every page, and a mistyped filter is an error', async () => {
  mock.orders = Array.from({ length: 205 }, (_, i) => ({ order_number: `WK${i}`, status: 'open' }));
  assert.equal(JSON.parse((await nss('list-orders', '--all')).out).data.length, 205);
  assert.match((await nss('list-orders', '--state', 'open')).err, /Unknown option '--state'/);
  assert.match((await nss('get-order')).err, /takes <order_number>/);
});

test('ids are escaped in the path', async () => {
  await nss('get-order', '../balance');
  assert.equal(mock.requests.at(-1).route, '/orders/..%2Fbalance');
});

test('accounts - private file, no guessing between two, no secret in errors', async () => {
  if (process.platform !== 'win32') assert.equal((await stat(path.join(dir, 'nextsmartship', 'accounts.json'))).mode & 0o777, 0o600);
  await saveAccount('other', { client_id: 'id', client_secret: 'wrongsecret' }, env);
  assert.deepEqual(Object.keys(await readAccounts(env)), ['shop', 'other']);
  const unnamed = await nss('get-balance');
  assert.match(unnamed.err, /Add --account with one of: shop, other/);
  assert.equal(mock.requests.length, 0);
  assert.match((await nss('get-balance', '--account', 'shop')).err, /account: shop/);
  const refused = await nss('get-balance', '--account', 'other');
  assert.match(refused.err, /refused the credentials \(Bad client credentials\)/);
  assert.doesNotMatch(refused.err, /wrongsecret/);

  // Environment variables never win over saved accounts without being named, and never half count.
  env.NEXTSMARTSHIP_CLIENT_SECRET = 'good';
  assert.match((await nss('get-balance')).err, /one of: shop, other, environment/);
  assert.match((await nss('get-balance', '--account', 'environment')).err, /needs both a client ID and a client secret/);
  env.NEXTSMARTSHIP_CLIENT_ID = 'id';
  assert.equal((await nss('get-balance', '--account', 'environment')).code, 0);

  await writeFile(path.join(dir, 'nextsmartship', 'accounts.json'), '{"shop": sk_live_1}');
  assert.doesNotMatch((await nss('get-balance')).err, /sk_live/);
});

test('refused credentials stop a bulk run at once', async () => {
  await saveAccount('shop', { client_id: 'id', client_secret: 'bad' }, env);
  const result = await nss('bulk-create', await file('o.csv', csv(row('A1'), row('A2'))), '--yes');
  assert.equal(result.code, 1);
  assert.equal(mock.requests.length, 1);
});

test('order CSV - several products, tax numbers, and every problem listed at once', () => {
  const [order] = readOrders(`${HEADER},tax_credential_ioss,tags,warehouse_id\n${row('A1')},IM1234567890,"vip, gift",3\n${row('A1', { sku: 'MUG', qty: '2' })},IM1234567890,"vip, gift",3`);
  assert.deepEqual(order.items, [{ sku: 'BOTTLE', qty: 1 }, { sku: 'MUG', qty: 2 }]);
  assert.deepEqual(order.localized_fields, [{ key: 'TAX_CREDENTIAL_IOSS', value: 'IM1234567890' }]);
  assert.deepEqual(order.tags, ['vip', 'gift']);
  assert.equal(order.warehouse_id, 3);

  const bad = (text, pattern) => assert.throws(() => readOrders(text), pattern);
  bad(csv(row('A1', { zip: '2139' }), row('A2', { qty: '0' }), row('A3', { phone: '' })), /these 3 problems[\s\S]*leading zero[\s\S]*qty "0"[\s\S]*phone is blank/);
  bad(csv(row('A1', { phone: '6.14E+10' })), /phone "6.14E\+10" was turned into a rounded number/);
  bad(csv(row('5.12346E+12')), /reference_number "5.12346E\+12" was turned/);
  bad(csv(row('A1', { country: 'NZ', zip: '622' })), /too short for NZ/);
  assert.equal(readOrders(csv(row('A1', { zip: '02139-1234' }), row('A2', { country: 'GB', zip: 'M1 1AE' }))).length, 2);
  bad(csv(row('A1', { a2: 'Suite 2800, East' })), /line 2 does not have 12 columns/);
  bad(csv(row('A1'), row('A1')), /BOTTLE is already in this order/);
  bad(csv(row('A1'), row('A1', { sku: 'MUG', city: 'Boston' })), /differ from the first row/);
  bad(csv(row('ab1'), row('AB1', { first: 'Ann' })), /line 3 \(AB1\): the other columns differ/);
  bad(`${HEADER},colour\n${row('A1')},red`, /unknown columns: colour/);
  bad(csv(row('A1', { first: 'Jos\uFFFD' })), /not UTF-8/);
  bad(HEADER, /at least one order/);
});

test('CSV round trip, with a byte order mark and Windows line endings', () => {
  const rows = [{ a: 'x, "y"', b: 'two\nlines' }];
  assert.deepEqual(table(toCsv(['a', 'b'], rows)), rows);
  assert.deepEqual(parseCsv('\uFEFFa,b\r\n\r\n1,2\r\n'), [{ fields: ['a', 'b'], line: 1 }, { fields: ['1', '2'], line: 3 }]);
  assert.throws(() => parseCsv('a\n"b'), /never closed/);
});

test('a stray quote mark never merges two customers', () => {
  const noted = (...notes) => `${HEADER},note\n${notes.map((note, i) => `${row(`A${i}`)},${note}`).join('\n')}`;
  for (const note of ['12" box', '"6" bottle"', '"a" b']) assert.throws(() => readOrders(noted(note, note)), /line 2 has a stray double quote/, note);
  assert.equal(readOrders(noted('"12"" box"', ' "x" ', '""')).map((o) => o.note).join('|'), '12" box|x|');
  assert.equal(readOrders(csv(row('A1'), row('A2')).replaceAll('\n', '\r')).length, 2); // old Mac line endings
});

test('two live orders with one reference number are reported, not hidden', async () => {
  const orders = await file('o.csv', csv(row('A1')));
  await nss('bulk-create', orders, '--yes');
  mock.orders.push({ ...mock.orders[0], order_number: 'WK0', status: 'fulfilled' });
  for (const command of ['bulk-create', 'bulk-quote', 'bulk-status']) assert.match((await nss(command, orders)).out, /failed,.*2 orders share this reference_number/, command);
  assert.match((await nss('create-order', '--data', '{"reference_number":"A1"}', '--yes')).err, /2 orders share/);
});

test('a quotes file that was changed by hand cannot ship the wrong parcel', async () => {
  const orders = await file('o.csv', csv(row('A1'), row('A2')));
  await nss('bulk-create', orders, '--yes');
  const [head, a1, a2] = (await nss('bulk-quote', orders)).out.split('\n');
  const fulfill = async (...lines) => table((await nss('bulk-fulfill', await file('q.csv', [head, ...lines].join('\n')), '--yes')).out);
  assert.match((await fulfill(a1.replace('WK1', 'WK2')))[0].note, /belongs to another order/);
  for (const fee of ['', 'abc']) assert.match((await fulfill(a1.replace('10.00', fee)))[0].note, /above the quoted/);
  assert.equal(mock.orders[0].status, 'open');
  assert.deepEqual((await fulfill(a1, a1, a2)).map((r) => r.result), ['submitted', 'skipped', 'submitted']);
});

test('a reference number in another letter case still finds and ships its order', async () => {
  await nss('bulk-create', await file('o.csv', csv(row('ABC-1'))), '--yes');
  const quote = await nss('bulk-quote', await file('o.csv', csv(row('abc-1'))));
  assert.match((await nss('bulk-fulfill', await file('q.csv', quote.out), '--yes')).err, /1 submitted/);
});

test('a changed email, note, warehouse or tax number is reported', async () => {
  const head = `${HEADER},email,note,warehouse_id,tax_credential_ioss`;
  const make = async (email, note, warehouse, tax) => file('o.csv', `${head}\n${row('A1', { country: 'IT', zip: '00100' })},${email},${note},${warehouse},${tax}`);
  await nss('bulk-create', await make('a@x.com', 'Hi', 1, 'IM1234567890'), '--yes');
  assert.match((await nss('bulk-quote', await make('A@x.com', 'hi', '', 'im1234567890'))).err, /1 quoted/);
  assert.match((await nss('bulk-quote', await make('a@x.com', '', 1, 'IM1234567890'))).out, /has a different note$/m);
  assert.match((await nss('bulk-quote', await make('b@x.com', 'Gift', 2, 'IM0000000000'))).out, /different email, note, warehouse_id, TAX_CREDENTIAL_IOSS/);

  const german = (house) => file('de.csv', `${HEADER},shipping_house_number_de\n${row('A2', { country: 'DE', zip: '10115' })},${house}`);
  await nss('bulk-create', await german('12A'), '--yes');
  assert.match((await nss('bulk-quote', await german(''))).out, /has a different SHIPPING_HOUSE_NUMBER_DE/);
});

test('when the connection goes, a bulk run stops and still reports what it did', async () => {
  const orders = await file('o.csv', csv(row('A1'), row('A2'), row('A3')));
  const drops = (method, route, times) => Array.from({ length: times }, () => ({ method, route, status: 'drop' }));
  mock.failNext = drops('POST', '/oauth/token', 9);
  const offline = await nss('bulk-create', orders, '--yes');
  assert.match(offline.err, /error: NextSmartShip could not be reached/);
  assert.equal(mock.requests.length, 3);

  mock.failNext = [];
  await nss('bulk-create', orders, '--yes');
  const quotes = await file('q.csv', (await nss('bulk-quote', orders)).out);
  const before = mock.writes().length;
  mock.failNext = drops('GET', '/orders/WK2', 3); // while it is still checking, so nothing may be submitted
  assert.match((await nss('bulk-fulfill', quotes, '--yes')).err, /could not be reached/);
  assert.equal(mock.writes().length, before);
  mock.failNext = drops('POST', '/orders/WK1/fulfillments', 1);
  assert.deepEqual(table((await nss('bulk-fulfill', quotes, '--yes')).out).map((r) => r.result), ['unknown', 'failed', 'failed']);
  mock.failNext = drops('POST', '/orders/WK2/fulfillments', 1);
  const rows = table((await nss('bulk-fulfill', quotes, '--yes')).out);
  assert.deepEqual(rows.map((r) => r.result), ['submitted', 'unknown', 'failed']);
  assert.match(rows[2].note, /not tried/);

  mock.failNext = [{ method: 'POST', route: '/orders', status: 'signed out' }];
  const more = await nss('bulk-create', await file('o2.csv', csv(row('A1'), row('A4'), row('A5'))), '--yes');
  assert.deepEqual(table(more.out).map((r) => r.result), ['exists', 'failed', 'failed']);
});

test('setup hides the secret, even when both values are pasted at once, and saves only what works', async () => {
  const setup = async (name, typed) => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    let screen = '';
    const stdout = new PassThrough().on('data', (chunk) => { screen += chunk; });
    io = { stdin, stdout };
    const done = nss('setup', ...name.split(' '));
    stdin.write(typed);
    setTimeout(() => stdin.write('good\r'), 50);
    const result = await done;
    return { ...result, screen };
  };
  for (const typed of ['my-id\r', 'my-id\rgood\r', 'my-id\rgood']) { // a pasted secret is dropped, then typed again
    const saved = await setup('second', typed);
    assert.match(saved.out, /Signed in\. Saved "second"/);
    assert.match(saved.screen, /my-id/);
    assert.doesNotMatch(saved.screen, /good/);
  }
  assert.deepEqual((await readAccounts(env)).second, { client_id: 'my-id', client_secret: 'good' });
  if (process.platform !== 'win32') assert.equal((await stat(path.join(dir, 'nextsmartship', 'accounts.json'))).mode & 0o777, 0o600);

  for (const name of ['--help', '-shop', 'two words', '__proto__', 'environment']) assert.match((await setup(name, '')).err, /short name/, name);
  io = { stdin: new PassThrough() };
  assert.match((await nss('setup', 'third')).err, /in a terminal/);
  io = {};
  env.NEXTSMARTSHIP_CLIENT_ID = 'id';
  assert.equal((await nss('accounts')).out, 'shop\nsecond\nenvironment');
});

test('tracking queries are reads, a busy server is retried, and empty ids are refused', async () => {
  const body = await file('t.json', '{"tracking_numbers":["NSS1"]}');
  mock.failNext = [{ method: 'POST', route: '/trackings/queries', status: 500 }, { method: 'POST', route: '/trackings/queries', status: 429 }];
  assert.equal(JSON.parse((await nss('query-trackings', '--data', body)).out).data[0].tracking_number, 'NSS1');
  mock.failNext = Array.from({ length: 3 }, () => ({ method: 'POST', route: '/oauth/token', status: 429 }));
  assert.match((await nss('get-balance')).err, /sign-in is not working/);
  await nss('list-inventory', '--product_id', '1', '--product_id', '2');
  assert.deepEqual(mock.requests.at(-1).query.getAll('product_id'), ['1', '2']);
  const before = mock.requests.length;
  for (const id of ['', '.', '..']) assert.match((await nss('cancel-order', id, '--yes')).err, /empty or invalid <order_number>/);
  assert.match((await nss('bulk-status', await file('b.csv', 'reference_number,city\nA1,Rome\n,Oslo'))).err, /blank on line 3/);
  assert.equal(mock.requests.length, before);
});

test('a create that the API redirects, or answers without an order number, is never called created', async () => {
  for (const status of ['redirect', 'no number']) {
    mock.failNext = [{ method: 'POST', route: '/orders', status }];
    const result = await nss('bulk-create', await file('o.csv', csv(row('A1'))), '--yes');
    assert.equal(result.code, 1, status);
    assert.equal(table(result.out)[0].result, 'unknown', status);
    assert.equal(mock.requests.findLast((r) => r.route === '/orders').method, 'POST');
  }
});

test('a lookup that gives fewer orders than it counts is an error, so nothing ships twice', async () => {
  mock.failNext = [{ method: 'GET', route: '/orders', status: 'short' }];
  const result = await nss('bulk-create', await file('o.csv', csv(row('A1'))), '--yes');
  assert.match(table(result.out)[0].note, /gave 0 of 1/);
  assert.equal(mock.writes().length, 0);
});

test('a blank or repeated filter is refused, because a blank one would list every order', async () => {
  for (const blank of ['', ' ']) assert.match((await nss('list-orders', '--reference_number', blank)).err, /--reference_number is empty/);
  assert.match((await nss('list-inventory', '--product_id', '1', '--product_id', '')).err, /--product_id is empty/);
  assert.match((await nss('list-orders', '--status', 'open', '--status', 'fulfilled')).err, /--status takes one value/);
  assert.equal(mock.requests.length, 0);
});

const quoted = async () => {
  await nss('bulk-create', await file('o.csv', csv(row('A1'))), '--yes');
  return file('q.csv', (await nss('bulk-quote', path.join(dir, 'o.csv'))).out);
};

test('a submit whose answer is unclear is unknown, because the parcel may be on its way', async () => {
  for (const after of [{ status: 303 }, { status: 500, json: { error: { code: 'X', message: 'm', fields: { a: 1 } } } }, { status: 500, json: { error: { fields: [null] } } }, { status: 200, json: { data: {} } }]) {
    mock.orders = [];
    const quotes = await quoted();
    mock.failNext = [{ method: 'POST', route: '/orders/WK1/fulfillments', after }];
    const result = await nss('bulk-fulfill', quotes, '--yes');
    assert.equal(mock.orders[0].status, 'requested');
    assert.equal(table(result.out)[0].result, 'unknown', JSON.stringify(after));
    assert.match(result.out, /may or may not have happened/);
  }
});

test('an option without a price is never the cheapest, and never submitted', async () => {
  const option = (route_id, total) => ({ warehouse_id: 1, route_id, channel_id: 1, route_name_en: `R${route_id}`, min_transit_days: 1, max_transit_days: 2, estimated_fee: { total } });
  for (const none of [null, '', undefined, true, ' ', [], 'free']) {
    mock.orders = []; mock.options = [option(1, none), option(2, 12)];
    const quotes = await quoted();
    assert.match(await readFile(quotes, 'utf8'), /R2.*12\.00/);
    mock.options = [option(1, 5), option(2, none)];
    assert.match(table((await nss('bulk-fulfill', quotes, '--yes')).out)[0].note, /has no price now/);
    assert.equal(mock.orders[0].status, 'open');
    mock.options = [option(1, none)];
    assert.match((await nss('bulk-quote', path.join(dir, 'o.csv'))).out, /no shipping option has a price/);
  }
});

test('a lookup that cannot be trusted stops the order', async () => {
  const orders = await file('o.csv', csv(row('A1')));
  for (const [json, why] of [
    [{ success: true, pagination: {}, data: null }, /did not say how many/],
    [{ success: true, data: null }, /did not say how many/],
    [{ success: true, pagination: { total: 1 }, data: [{ reference_number: 'A10', order_number: 'WK9', status: 'open' }] }, /asked for order A1 and got A10/],
  ]) {
    mock.failNext = [{ method: 'GET', route: '/orders', json }];
    assert.match(table((await nss('bulk-create', orders, '--yes')).out)[0].note, why);
  }
  const page = (total) => ({ method: 'GET', route: '/transactions', json: { success: true, pagination: { total }, data: Array.from({ length: 100 }, (_, id) => ({ id })) } });
  mock.failNext = [page(150), page(151)];
  assert.match((await nss('list-transactions', '--all')).err, /changed while it was read/);
  mock.failNext = [page(200), page(200)]; // one left and one came, so the count is the same and a record is there twice
  assert.match((await nss('list-transactions', '--all')).err, /changed while it was read/);
  const fees = Array.from({ length: 4 }, (_, i) => ({ order_number: 'WK1', amount: i }));
  mock.failNext = [{ method: 'GET', route: '/transactions', json: { success: true, pagination: { total: 4 }, data: fees } }];
  assert.equal((await nss('list-transactions', '--all')).code, 0);
  mock.failNext = [{ method: 'GET', route: '/orders', json: { success: true, pagination: { total: 4 }, data: fees } }];
  assert.match((await nss('list-orders', '--all')).err, /changed while it was read/);
  assert.deepEqual(mock.writes(), []);
});

test('create-order needs a real reference and an order number', async () => {
  const create = (reference_number) => nss('create-order', '--data', JSON.stringify({ reference_number, items: [] }), '--yes');
  for (const blank of ['', '  ', undefined]) assert.match((await create(blank)).err, /reference_number is required/);
  assert.equal((await create('A1')).code, 0);
  assert.match((await create(' a1 ')).err, /already has order WK1/);
  await create(' A2 ');
  assert.equal(mock.orders[1].reference_number, 'A2');
  mock.failNext = [{ method: 'POST', route: '/orders', status: 'no number' }];
  assert.match((await create('B1')).err, /no order number.*may or may not/);
  await writeFile(path.join(dir, 'latin.json'), Buffer.from('{"reference_number":"Ren\xe9"}', 'latin1'));
  assert.match((await nss('create-order', '--data', path.join(dir, 'latin.json'), '--yes')).err, /not UTF-8/);
});

test('no single write is sent twice, and a blank id is refused', async () => {
  await quoted();
  for (const [name, route, ...more] of [['fulfill-order', '/orders/WK1/fulfillments', '--data', '{"route_id":15,"channel_id":492}'], ['cancel-order', '/orders/WK1/cancellations'], ['update-order', '/orders/WK1', '--data', '{"note":"x"}']]) {
    const method = name === 'update-order' ? 'PATCH' : 'POST';
    mock.failNext = [{ method, route, status: 503 }, { method, route, status: 503 }];
    mock.requests.length = 0;
    assert.match((await nss(name, 'WK1', ...more, '--yes')).err, /may or may not/, name);
    assert.equal(mock.writes().length, 1, name);
  }
  assert.match((await nss('cancel-order', ' ', '--yes')).err, /empty or invalid/);
});

test('the secret goes to no other host, and into no message', async () => {
  mock.failNext = [{ method: 'POST', route: '/oauth/token', after: { status: 307 } }];
  assert.match((await nss('get-balance')).err, /sign-in is not working \(HTTP 307\)/);
  assert.ok(!mock.requests.some((r) => r.route === '/elsewhere'));
  mock.failNext = [{ method: 'POST', route: '/oauth/token', after: { status: 401, json: { error_description: 'bad form client_secret=good' } } }];
  const refused = await nss('get-balance');
  assert.match(refused.err, /client_secret=\*\*\*/);
  await saveAccount('shop', { client_id: 'id', client_secret: 'a+b/c d=' }, env);
  mock.failNext = [{ method: 'POST', route: '/oauth/token', after: { status: 401, json: { error_description: 'bad form client_secret=a%2Bb%2Fc+d%3D' } } }];
  assert.match((await nss('get-balance')).err, /client_secret=\*\*\*/);
  await saveAccount('shop', { client_id: 'id\r', client_secret: 'good\r\n' }, env); // loaded from a Windows file
  assert.equal((await nss('get-balance')).code, 0);
});

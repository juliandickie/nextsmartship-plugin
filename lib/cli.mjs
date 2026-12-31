import { readFile } from 'node:fs/promises';
import { buffer as readStream } from 'node:stream/consumers';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { Client, NssError, accountsPath, listAccounts, pickAccount, saveAccount } from './api.mjs';
import * as bulk from './bulk.mjs';
import { toCsv } from './csv.mjs';

const PAGE = ['page', 'page_size'];
// Named after the operationId of each endpoint in https://docs.nextsmartship.com
export const OPS = {
  'create-product': ['POST', '/products'],
  'list-products': ['GET', '/products', ['sku', 'keyword', ...PAGE]],
  'get-product': ['GET', '/products/{product_id}'],
  'update-product': ['PUT', '/products/{product_id}'],
  'delete-product': ['DELETE', '/products/{product_id}'],
  'create-order': ['POST', '/orders'],
  'list-orders': ['GET', '/orders', ['status', 'order_number', 'reference_number', 'created_after', 'created_before', ...PAGE]],
  'get-order': ['GET', '/orders/{order_number}'],
  'update-order': ['PATCH', '/orders/{order_number}'],
  'cancel-order': ['POST', '/orders/{order_number}/cancellations'],
  'get-shipping-options': ['GET', '/orders/{order_number}/shipping-options'],
  'fulfill-order': ['POST', '/orders/{order_number}/fulfillments'],
  'get-order-fees': ['GET', '/orders/{order_number}/fees'],
  'get-order-transfer-label': ['GET', '/orders/{order_number}/transfer-label'],
  'list-inventory': ['GET', '/inventory', ['warehouse_id', 'product_id', ...PAGE]],
  'get-inventory': ['GET', '/inventory/{product_id}'],
  'list-warehouses': ['GET', '/warehouses'],
  'get-balance': ['GET', '/balance'],
  'list-transactions': ['GET', '/transactions', ['occurred_after', 'occurred_before', 'order_number', ...PAGE]],
  'get-tracking': ['GET', '/trackings/{tracking_number}', ['number_type']],
  'query-trackings': ['POST', '/trackings/queries'],
  'create-webhook': ['POST', '/webhooks'],
  'list-webhooks': ['GET', '/webhooks'],
  'get-webhook': ['GET', '/webhooks/{webhook_id}'],
  'update-webhook': ['PATCH', '/webhooks/{webhook_id}'],
  'delete-webhook': ['DELETE', '/webhooks/{webhook_id}'],
};
const NO_BODY = new Set(['cancel-order', 'delete-product', 'delete-webhook']);

const BULK = {
  'bulk-create': [bulk.bulkCreate, bulk.CREATE_COLUMNS, { yes: { type: 'boolean' } }],
  'bulk-quote': [bulk.bulkQuote, bulk.QUOTE_COLUMNS, { pick: { type: 'string' } }],
  'bulk-fulfill': [bulk.bulkFulfill, bulk.FULFILL_COLUMNS, { yes: { type: 'boolean' } }],
  'bulk-status': [bulk.bulkStatus, bulk.STATUS_COLUMNS, {}],
};

const isWrite = (name) => OPS[name][0] !== 'GET' && name !== 'query-trackings';

const HELP = `nss - NextSmartShip from the command line

Set up
  nss setup <account>              save credentials (run it yourself in a terminal)
  nss accounts                     list the saved account names

Ship many orders (each prints CSV)
  nss bulk-create <orders.csv> [--yes]
  nss bulk-quote <orders.csv> [--pick cheapest|fastest] > quotes.csv
  nss bulk-fulfill <quotes.csv> [--yes]
  nss bulk-status <orders.csv>

Every API endpoint (each prints JSON)
${Object.entries(OPS).map(([name, [method, route, query = []]]) => {
    const ids = [...route.matchAll(/\{(\w+)\}/g)].map((m) => ` <${m[1]}>`).join('');
    const data = `${method === 'GET' || NO_BODY.has(name) ? '' : ' --data <json>'}${isWrite(name) ? ' [--yes]' : ''}`;
    return `  nss ${name}${ids}${data}${query.map((q) => ` [--${q}]`).join('')}${query.includes('page') ? ' [--all]' : ''}`;
  }).join('\n')}

  --account <name>   which account to use, required when more than one is saved
  --yes              do it. Without it, a command that changes anything only shows what it would do.
  --data             JSON text, a file path, or - for stdin
  --all              every page of a list
`;

// Read as UTF-8 without a check, an older file prints damaged names on the parcel.
function decode(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw new NssError('--data is not UTF-8. Save the file again as UTF-8.'); }
}

async function readData(value) {
  if (value === undefined) throw new NssError('--data is required (JSON text, a file path, or - for stdin)');
  const text = value.trimStart().startsWith('{') ? value : decode(value === '-' ? await readStream(process.stdin) : await readFile(value));
  try { return JSON.parse(text); } catch (error) { throw new NssError(`--data is not valid JSON: ${error.message}`); }
}

async function setup(name, { base, env, out, stdin, stdout }) {
  if (!/^[a-z0-9][\w-]*$/i.test(name) || name === 'environment') throw new NssError('Give the account a short name without spaces, for example: nss setup myshop');
  if (!stdin.isTTY) throw new NssError('Run this yourself in a terminal, so that the secret never passes through a chat');
  // Nothing typed after the first line break is shown, even if the ID and the secret are pasted together.
  let hidden = false;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!hidden) stdout.write(chunk);
      hidden ||= chunk.includes('\n');
      done();
    },
  });
  const rl = createInterface({ input: stdin, output, terminal: true });
  try {
    const client_id = (await rl.question('Client ID: ')).trim();
    stdout.write('Client secret (not shown): ');
    rl.write(null, { ctrl: true, name: 'u' }); // drop the rest of a paste, or the secret is sent twice in a row
    const client_secret = (await rl.question('')).trim();
    stdout.write('\n');
    await new Client({ client_id, client_secret }, { base }).token();
    out(`Signed in. Saved "${name}" to ${await saveAccount(name, { client_id, client_secret }, env)}`);
  } finally {
    rl.close();
  }
}

async function dispatch(argv, io) {
  const { base, env, out, err, retryMs } = io;
  const [name, ...rest] = argv;
  if (!name || ['help', '--help', '-h'].includes(name)) { out(HELP); return 0; }
  if (name === 'setup') { await setup(rest.join(' '), io); return 0; }
  if (name === 'accounts') {
    const names = Object.keys(await listAccounts(env));
    out(names.length ? names.join('\n') : `No accounts in ${accountsPath(env)}`);
    return 0;
  }
  const isBulk = Object.hasOwn(BULK, name);
  if (!isBulk && !Object.hasOwn(OPS, name)) throw new NssError(`Unknown command "${name}". Run: nss help`);

  const [method, template, query = []] = OPS[name] ?? [];
  const options = isBulk ? BULK[name][2] : {
    ...Object.fromEntries(query.map((q) => [q, { type: 'string', multiple: q === 'product_id' }])),
    ...(query.includes('page') && { all: { type: 'boolean' } }),
    ...(method !== 'GET' && !NO_BODY.has(name) && { data: { type: 'string' } }),
    ...(isWrite(name) && { yes: { type: 'boolean' } }),
  };
  const { values, positionals, tokens } = parseArgs({ args: rest, options: { ...options, account: { type: 'string' } }, allowPositionals: true, tokens: true });
  const given = tokens.filter((t) => t.kind === 'option').map((t) => t.name);
  const twice = given.find((flag, i) => given.indexOf(flag) !== i && !options[flag]?.multiple);
  if (twice) throw new NssError(`--${twice} takes one value, and was given more than once`);
  // An unset shell variable gives '', and a blank filter would ask for everything.
  const blank = Object.keys(values).find((flag) => [values[flag]].flat().some((value) => typeof value === 'string' && !value.trim()));
  if (blank) throw new NssError(`--${blank} is empty`);
  const { account: accountName, data, yes, all, ...flags } = values;

  const wanted = isBulk ? ['file'] : [...template.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
  if (positionals.length !== wanted.length) throw new NssError(`${name} takes ${wanted.length ? `<${wanted.join('> <')}>` : 'no arguments'}, and got ${positionals.length}`);
  // An unset shell variable gives '', and a URL drops '.' and '..', so each would reach another endpoint.
  if (positionals.some((p) => /^\.{0,2}$/.test(p.trim()))) throw new NssError(`${name} got an empty or invalid <${wanted.join('> <')}>`);
  const account = await pickAccount(accountName, env);
  err(`account: ${account.name}`);
  const client = new Client(account, { base, retryMs });

  if (isBulk) {
    const [work, columns] = BULK[name];
    const { rows, summary } = await work(client, await readFile(positionals[0], 'utf8'), { yes, ...flags });
    out(toCsv(columns, rows));
    const counts = Object.entries(Object.groupBy(rows, (r) => r.result)).map(([result, group]) => `${group.length} ${result}`);
    err([...counts, ...summary].join(', '));
    if (rows.some((r) => r.result.startsWith('would'))) err('Dry run, nothing was changed. Add --yes to do it.');
    return rows.some((r) => ['failed', 'unknown', 'differs'].includes(r.result)) ? 1 : 0;
  }

  const route = positionals.reduce((r, id) => r.replace(/\{\w+\}/, () => encodeURIComponent(id)), template);
  const body = options.data ? await readData(data) : undefined;
  let answer;
  if (isWrite(name) && !yes) {
    err('Dry run, nothing was changed. Add --yes to do it.');
    answer = { dry_run: true, method, route, body };
  } else if (name === 'create-order') answer = await client.createOrder(body);
  else if (all) answer = await client.all(route, flags);
  else answer = await client.call(method, route, { query: flags, body, read: !isWrite(name) });
  out(JSON.stringify(answer, null, 2));
  return 0;
}

export async function run(argv, { base, env = process.env, out = console.log, err = console.error, retryMs, stdin = process.stdin, stdout = process.stdout } = {}) {
  try {
    return await dispatch(argv, { base, env, out, err, retryMs, stdin, stdout });
  } catch (error) {
    err(`error: ${error.message}`);
    return 1;
  }
}

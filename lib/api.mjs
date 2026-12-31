import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const BASE = 'https://api.nextsmartship.com';
const VERSION = '2026-07-01';

export const UNCERTAIN = 'This change may or may not have happened, so check before you repeat it.';

// uncertain: a change may have happened. stop: a bulk run should not go on to the next order.
export class NssError extends Error {
  constructor(message, { uncertain = false, stop = false } = {}) {
    super(message);
    Object.assign(this, { uncertain, stop });
  }
}

export const accountsPath = (env = process.env) =>
  path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'nextsmartship', 'accounts.json');

export async function readAccounts(env = process.env) {
  const file = accountsPath(env);
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    // The parser's own message can quote the file, and the file holds secrets.
    throw new NssError(`${file} is not valid JSON. Fix it, or delete it and run: nss setup <account>`);
  }
}

export async function saveAccount(name, credentials, env = process.env) {
  const file = accountsPath(env);
  const accounts = await readAccounts(env);
  accounts[name] = credentials;
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  // A new private file swapped into place, so no one can read it early and a crash cannot empty it.
  const temporary = `${file}.${process.pid}`;
  await writeFile(temporary, `${JSON.stringify(accounts, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
  return file;
}

export async function listAccounts(env = process.env) {
  const { NEXTSMARTSHIP_CLIENT_ID: client_id, NEXTSMARTSHIP_CLIENT_SECRET: client_secret } = env;
  return { ...await readAccounts(env), ...((client_id || client_secret) && { environment: { client_id, client_secret } }) };
}

// There is no default account on purpose. With several, a guess would ship a parcel from the
// wrong business and charge the wrong wallet.
export async function pickAccount(name, env = process.env) {
  const accounts = await listAccounts(env);
  const names = Object.keys(accounts);
  if (!names.length) throw new NssError('No NextSmartShip account is set up. Run in a terminal: nss setup <account>');
  if (!name && names.length > 1) throw new NssError(`Several accounts are set up. Add --account with one of: ${names.join(', ')}`);
  const chosen = name ?? names[0];
  if (!Object.hasOwn(accounts, chosen)) throw new NssError(`No account named "${chosen}". Accounts: ${names.join(', ')}`);
  // A secret loaded from a file can end in a hidden line break.
  const account = Object.fromEntries(Object.entries(accounts[chosen]).map(([key, value]) => [key, typeof value === 'string' ? value.trim() : value]));
  if (!account.client_id || !account.client_secret) throw new NssError(`Account "${chosen}" needs both a client ID and a client secret`);
  return { ...account, name: chosen };
}

export class Client {
  #token;

  constructor({ client_id, client_secret }, { base = BASE, retryMs = 1000 } = {}) {
    Object.assign(this, { client_id, client_secret, base, retryMs });
  }

  // Repeating a write whose answer was lost could ship twice, so only reads and sign-in repeat.
  async #send(url, init, repeat) {
    const attempts = repeat ? 3 : 1;
    for (let attempt = 1; ; attempt++) {
      let failure;
      try {
        // Following a redirect would turn a POST into a GET, and report success for something never sent.
        const res = await fetch(url, { redirect: repeat ? 'follow' : 'manual', ...init, signal: AbortSignal.timeout(30_000) });
        const text = await res.text();
        if (attempt === attempts || (res.status < 500 && res.status !== 429)) {
          let json;
          try { json = JSON.parse(text); } catch { /* handled by the caller as a non-JSON answer */ }
          return { res, json };
        }
      } catch (error) {
        failure = error;
      }
      if (failure && attempt === attempts) {
        const reason = failure.cause?.code ?? failure.message;
        throw new NssError(repeat || /^(ECONNREFUSED|ENOTFOUND)$/.test(reason)
          ? `NextSmartShip could not be reached (${reason})`
          : `No answer from NextSmartShip (${reason}). ${UNCERTAIN}`, { uncertain: !repeat && !/^(ECONNREFUSED|ENOTFOUND)$/.test(reason), stop: true });
      }
      await new Promise((resolve) => setTimeout(resolve, this.retryMs * attempt));
    }
  }

  #hide(text) {
    const sent = new URLSearchParams([['', this.client_secret ?? '']]).toString().slice(1); // as the sign-in form writes it
    return [this.client_secret, sent, this.#token].filter(Boolean).reduce((t, secret) => t.replaceAll(secret, '***'), String(text));
  }

  // shortcut: one token per run, not cached on disk. Cache it if the token endpoint gets a rate limit.
  async token() {
    if (this.#token) return this.#token;
    const { res, json } = await this.#send(`${this.base}/oauth/token`, {
      method: 'POST',
      redirect: 'manual', // another host must never see the secret
      body: new URLSearchParams({ client_id: this.client_id, client_secret: this.client_secret, grant_type: 'client_credentials' }),
    }, true);
    if (!res.ok || !json?.access_token) {
      const reason = this.#hide(json?.error_description ?? json?.error?.message ?? `HTTP ${res.status}`);
      throw new NssError(`${[400, 401, 403].includes(res.status) ? 'NextSmartShip refused the credentials' : 'NextSmartShip sign-in is not working'} (${reason})`, { stop: true });
    }
    this.#token = json.access_token;
    return this.#token;
  }

  async call(method, route, { query = {}, body, read = method === 'GET' } = {}) {
    const url = new URL(`${this.base}/api/${VERSION}${route}`);
    for (const [key, value] of Object.entries(query)) {
      for (const one of [value].flat()) if (one !== undefined) url.searchParams.append(key, one);
    }
    const attempt = async () => this.#send(url, {
      method,
      headers: { Authorization: `Bearer ${await this.token()}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }, read);
    let { res, json } = await attempt();
    if (res.status === 401) { // refused before it was processed, so a second try is safe for writes too
      this.#token = undefined;
      ({ res, json } = await attempt());
    }
    if (!res.ok || json?.success !== true) {
      const { code = `HTTP_${res.status}`, message = 'the answer was not in the documented format', fields } = json?.error ?? {};
      const details = Array.isArray(fields) ? fields.map((f) => `${f?.field}: ${f?.message}`).join('; ') : '';
      const text = this.#hide(`${code}: ${message}${details ? ` (${details})` : ''}${json?.request_id ? ` [request_id ${json.request_id}]` : ''}`);
      // Only a 4xx is a clear no. A redirect can follow a change that was made.
      const uncertain = !read && !(res.status >= 400 && res.status < 500);
      throw new NssError(uncertain ? `${text} ${UNCERTAIN}` : text, { uncertain });
    }
    return json;
  }

  async all(route, query = {}) {
    const data = [];
    let expected;
    for (let page = 1; ; page++) {
      const answer = await this.call('GET', route, { query: { ...query, page, page_size: 100 } });
      const batch = answer.data ?? [];
      data.push(...batch);
      const total = answer.pagination?.total;
      if (!Number.isInteger(total)) throw new NssError(`${route} did not say how many records there are, so nobody can tell whether the list is complete`);
      // A record that comes or goes moves the others to another page, and one is read twice or not at all.
      if (total !== (expected ??= total)) throw new NssError(`${route} changed while it was read. Run it again.`);
      // A missing order would look new, and ship a second time.
      if (!batch.length && data.length < total) throw new NssError(`${route} gave ${data.length} of ${total} records, so the list is not complete. Run it again.`);
      // One can leave while another arrives, and then the count stays the same.
      const ids = data.map((r) => r?.id ?? (route === '/orders' ? r?.order_number : undefined)).filter((id) => id !== undefined); // one order can have many transactions
      if (new Set(ids).size < ids.length) throw new NssError(`${route} changed while it was read. Run it again.`);
      if (!batch.length || data.length >= total) return { ...answer, pagination: { total }, data };
    }
  }

  // The API blocks a repeated reference_number only while the first order is active, so once
  // that order has shipped a second one would be accepted. The list also defaults to six months.
  async findOrder(reference) {
    const { data } = await this.all('/orders', { reference_number: reference, created_after: '1970-01-01T00:00:00Z' });
    // The API does not mind letter case. Anything else is an answer to another question.
    const same = (o) => String(o.reference_number ?? '').trim().toLowerCase() === String(reference).trim().toLowerCase();
    const other = data.find((o) => !same(o));
    if (other) throw new NssError(`asked for order ${reference} and got ${other.reference_number}, so this lookup cannot be trusted`);
    const live = data.filter((o) => o.status !== 'cancelled');
    if (live.length > 1) throw new NssError(`${live.length} orders share this reference_number: ${live.map((o) => `${o.order_number} ${o.status}`).join(', ')}`);
    return { live: live[0], cancelled: data.find((o) => o.status === 'cancelled') };
  }

  async createOrder(body) {
    const reference_number = String(body?.reference_number ?? '').trim();
    if (!reference_number) throw new NssError('reference_number is required, because it is what stops an order shipping twice');
    const { live } = await this.findOrder(reference_number);
    if (live) throw new NssError(`reference_number ${reference_number} already has order ${live.order_number} (${live.status})`);
    const answer = await this.call('POST', '/orders', { body: { ...body, reference_number } });
    if (!answer.data?.order_number) throw new NssError(`The answer has no order number. ${UNCERTAIN}`, { uncertain: true });
    return answer;
  }
}

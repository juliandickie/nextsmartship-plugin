import { createServer } from 'node:http';

// A small stand-in for the NextSmartShip API that keeps state, built from the published spec
// and checked against the live API.
export async function startMock() {
  const mock = { requests: [], orders: [], options: null, fee: 10, balance: 500, tokens: 0, revoked: false, failNext: [] };
  const optionsFor = () => mock.options ?? [
    { warehouse_id: 1, route_id: 15, channel_id: 492, route_name_en: 'Economic', min_transit_days: 10, max_transit_days: 16, estimated_fee: { total: mock.fee } },
    { warehouse_id: 1, route_id: 16, channel_id: 500, route_name_en: 'Express', min_transit_days: 3, max_transit_days: 5, estimated_fee: { total: mock.fee * 3 } },
  ];

  // The live API matches a reference number without regard to letter case.
  const sameReference = (a, b) => a?.toLowerCase() === b.toLowerCase();

  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://mock');
    const route = url.pathname.replace('/api/2026-07-01', '');
    mock.requests.push({ method: req.method, route, query: url.searchParams, raw });
    let instead;
    const send = (status, json) => { res.writeHead(instead?.status ?? status, { 'content-type': 'application/json', location: '/elsewhere' }); res.end(JSON.stringify(instead?.json ?? json)); };
    const ok = (data, status = 200, extra = {}) => send(status, { success: true, request_id: 'R1', ...extra, data });
    const fail = (status, code, message, fields) => send(status, { success: false, request_id: 'R1', error: { code, message, fields } });

    const failure = mock.failNext.findIndex((f) => f.method === req.method && f.route === route);
    if (failure !== -1) {
      const [{ status, after, json }] = mock.failNext.splice(failure, 1);
      if (json) return send(200, json);
      if (after) instead = after; // the work is done, and then the answer is this
      else {
      if (status === 'drop') return req.socket.destroy();
      if (status === 'signed out') { mock.signedOut = true; return fail(401, 'UNAUTHORIZED', 'token expired'); }
      if (status === 'redirect') { res.writeHead(302, { location: url.pathname }); return res.end(); }
      if (status === 'short') return ok(null, 200, { pagination: { page: 1, page_size: 100, total: 1 } });
      if (status === 'no number') return ok({}, 201);
      return fail(status, 'INTERNAL_ERROR', 'an unexpected error occurred', null);
      }
    }

    if (route === '/oauth/token') {
      const form = new URLSearchParams(raw);
      if (mock.signedOut || form.get('client_secret') !== 'good' || form.get('grant_type') !== 'client_credentials') return send(401, { error: 'invalid_client', error_description: 'Bad client credentials' });
      mock.tokens += 1;
      return send(200, { access_token: `t${mock.tokens}`, expires_in: 86400, token_type: 'Bearer' });
    }
    if (req.headers.authorization !== `Bearer t${mock.tokens}`) return fail(401, 'UNAUTHORIZED', 'missing bearer token');
    if (mock.revoked) { mock.revoked = false; return fail(401, 'UNAUTHORIZED', 'token expired'); }
    if (route === '/balance') return ok({ available_amount: mock.balance, currency: 'USD' });
    if (route === '/inventory') return ok([], 200, { pagination: { page: 1, page_size: 100, total: 0 } });
    if (route === '/trackings/queries') return ok(JSON.parse(raw).tracking_numbers.map((tracking_number) => ({ tracking_number })));
    if (route === '/orders' && req.method === 'GET') {
      const reference = url.searchParams.get('reference_number');
      const found = mock.orders.filter((o) => !reference || sameReference(o.reference_number, reference));
      const page = Number(url.searchParams.get('page') ?? 1);
      const size = Number(url.searchParams.get('page_size') ?? 20);
      const data = found.toReversed().slice((page - 1) * size, page * size);
      return ok(data.length ? data : null, 200, { pagination: { page, page_size: size, total: found.length } });
    }
    if (route === '/orders' && req.method === 'POST') {
      const body = JSON.parse(raw);
      const active = ['open', 'requested', 'on_hold', 'scheduled', 'fulfilling'];
      if (mock.orders.some((o) => sameReference(o.reference_number, body.reference_number) && active.includes(o.status))) return fail(422, 'DUPLICATE_REFERENCE_NUMBER', 'platform order number duplicated');
      if (body.items.some((i) => i.sku === 'UNKNOWN')) return fail(400, 'INVALID_PARAMETER', 'invalid parameter', [{ field: 'items[0].sku', message: 'unknown sku' }]);
      const order = { ...body, warehouse_id: body.warehouse_id || 1, order_number: `WK${mock.orders.length + 1}`, status: 'open', packages: [], hold_reason: '' };
      mock.orders.push(order);
      return ok({ order_number: order.order_number }, 201);
    }
    const [, number, action] = route.match(/^\/orders\/([^/]+)(?:\/(.+))?$/) ?? [];
    const order = mock.orders.find((o) => o.order_number === number);
    if (!order) return fail(404, 'RESOURCE_NOT_FOUND', 'not found');
    if (!action) return ok(order);
    const editable = ['open', 'on_hold'].includes(order.status);
    if (action === 'shipping-options') {
      if (!editable) return fail(422, 'ORDER_SHIPPING_OPTIONS_UNAVAILABLE', 'order is not open');
      order.options = optionsFor();
      return ok({ options: order.options });
    }
    if (action === 'fulfillments') {
      if (!editable) return fail(422, 'ORDER_CANNOT_REQUEST_FULFILLMENT', 'order is not open');
      const { route_id, channel_id } = JSON.parse(raw);
      if (!order.options) return fail(422, 'BUSINESS_RULE_VIOLATION', 'Can not find the shipping options associated with this order number.');
      if (!order.options.some((o) => o.route_id === route_id && o.channel_id === channel_id)) return fail(422, 'CHANNEL_UNAVAILABLE', 'channel unavailable');
      Object.assign(order, { status: 'requested', bought: { route_id, channel_id } });
      return ok({ order_number: number, status: 'requested' }, 202);
    }
    if (action === 'cancellations') {
      if (order.status === 'fulfilling') return ok({ cancellation_result: 'cancelling' }, 202);
      if (['partially_fulfilled', 'fulfilled', 'cancelled'].includes(order.status)) return fail(422, 'ORDER_CANNOT_BE_CANCELLED', 'order cannot be cancelled');
      order.status = 'cancelled';
      return ok({ cancellation_result: 'cancelled' });
    }
    return fail(404, 'RESOURCE_NOT_FOUND', 'not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  mock.base = `http://127.0.0.1:${server.address().port}`;
  mock.stop = () => { server.closeAllConnections(); server.close(); };
  mock.writes = () => mock.requests.filter((r) => r.method !== 'GET' && r.route !== '/oauth/token');
  return mock;
}

// Runs the proofs the capstone asks for and prints a transcript for EVIDENCE.md.
const BASE = process.env.BASE_URL || `http://127.0.0.1:${process.env.PORT || 3000}`;
const crypto = require('node:crypto');

const say = (label, value) => console.log(`${label}: ${JSON.stringify(value)}`);

async function call(method, path, { body, headers = {} } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, body: json };
}

async function main() {
  const stamp = Date.now();
  const created = await call('POST', '/tenants', { body: { name: `Proof ${stamp}`, email: `proof-${stamp}@example.com` } });
  const tenantId = created.body.tenant.id;
  say('1 create tenant', { status: created.status, plan: created.body.plan });

  const key = `proof-${stamp}`;
  const tokens = { input_tokens: 700, cached_input_tokens: 200, output_tokens: 300, reasoning_tokens: 50 };
  const first = await call('POST', '/generate', { body: { tenant_id: tenantId, ...tokens }, headers: { 'idempotency-key': key } });
  const second = await call('POST', '/generate', { body: { tenant_id: tenantId, ...tokens }, headers: { 'idempotency-key': key } });
  say('2 first call', { status: first.status, replay: first.body.idempotent_replay, cost: first.body.cost });
  say('3 same key again', { status: second.status, replay: second.body.idempotent_replay, cost: second.body.cost });

  const reuse = await call('POST', '/generate', { body: { tenant_id: tenantId, input_tokens: 1 }, headers: { 'idempotency-key': key } });
  say('4 same key, different body', { status: reuse.status, error: reuse.body.error });

  const usage = await call('GET', `/tenants/${tenantId}/usage`);
  say('5 usage rollup', { status: usage.status, api_calls: usage.body.api_calls, tokens: usage.body.tokens, cost: usage.body.cost });

  // Cost math against the pinned constants: 700*3000 + 200*300 + (300+50)*15000 + 500000 nanos
  const expectedNanos = 700n * 3000n + 200n * 300n + 350n * 15000n + 500000n;
  const expectedMicros = Number((expectedNanos + 500n) / 1000n);
  say('6 cost math', { expected_micros: expectedMicros, actual_micros: usage.body.cost.micros, match: expectedMicros === usage.body.cost.micros });

  // Boundary: push the Free tenant to exactly its call limit, then one over.
  const limit = usage.body.api_calls.limit;
  let allowed = 0;
  for (let i = usage.body.api_calls.used; i < limit; i += 1) {
    const r = await call('POST', '/generate', { body: { tenant_id: tenantId, input_tokens: 0 }, headers: { 'idempotency-key': `fill-${i}` } });
    if (r.status === 201) allowed += 1;
  }
  const over = await call('POST', '/generate', { body: { tenant_id: tenantId, input_tokens: 0 }, headers: { 'idempotency-key': `over-${stamp}` } });
  say('7 quota boundary', { filled_to: allowed + usage.body.api_calls.used, limit, over_status: over.status, error: over.body.error });

  // Token quota on a second tenant: request more tokens than the plan allows.
  const second2 = await call('POST', '/tenants', { body: { name: `Proof2 ${stamp}`, email: `proof2-${stamp}@example.com` } });
  const big = await call('POST', '/generate', {
    body: { tenant_id: second2.body.tenant.id, input_tokens: 200000 },
    headers: { 'idempotency-key': `big-${stamp}` },
  });
  say('8 token quota', { status: big.status, error: big.body.error, limit: big.body.limit });

  // Stripe webhook: signed event applies, replay is ignored, forged signature rejected.
  const sim = await call('POST', '/billing/checkout/simulate', { body: { tenant_id: second2.body.tenant.id } });
  say('9 checkout.simulate', { status: sim.status, webhook: sim.body.webhook_response });
  const planAfter = await call('GET', `/tenants/${second2.body.tenant.id}/usage`);
  say('10 plan after webhook', { plan: planAfter.body.plan });

  const forged = await fetch(`${BASE}/webhooks/stripe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=deadbeef' },
    body: JSON.stringify({ id: `evt_forged_${crypto.randomUUID()}`, type: 'checkout.session.completed', data: { object: {} } }),
  });
  say('11 forged signature', { status: forged.status, body: await forged.json() });

  const replay = await call('POST', '/webhooks/stripe', { body: {} });
  say('12 missing signature', { status: replay.status, error: replay.body.error });

  // Replaying the same event id must change nothing.
  const fixedId = `evt_replay_${stamp}`;
  const replayFirst = await call('POST', '/billing/checkout/simulate', { body: { tenant_id: second2.body.tenant.id, event_id: fixedId } });
  const replayAgain = await call('POST', '/billing/checkout/simulate', { body: { tenant_id: second2.body.tenant.id, event_id: fixedId } });
  say('13 event replay', {
    first: replayFirst.body.webhook_response,
    second: replayAgain.body.webhook_response,
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

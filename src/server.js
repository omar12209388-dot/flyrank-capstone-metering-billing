const express = require('express');
const crypto = require('node:crypto');
const { migrate, pool } = require('./db');
const meter = require('./meter');
const billing = require('./billing');
const { PRICING, PLANS } = require('./config');

const app = express();
const PORT = process.env.PORT || 3000;

// Stripe needs the raw body to verify a signature, so the webhook route gets its own parser.
app.post('/webhooks/stripe', express.raw({ type: '*/*' }), async (req, res) => {
  const signature = req.headers['stripe-signature'];
  if (!signature) return res.status(400).json({ error: 'Missing stripe-signature header' });

  let event;
  try {
    event = billing.verifyWebhook(req.body, signature);
  } catch (err) {
    return res.status(400).json({ error: `Invalid signature: ${err.message}` });
  }

  try {
    const result = await billing.handleEvent(event);
    if (result.duplicate) {
      return res.status(200).json({ received: true, duplicate: true, type: result.type });
    }
    res.json({ received: true, ...result });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to apply event' });
  }
});

app.use(express.json());

const fail = (res, err) => {
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
};

app.get('/', (req, res) => {
  res.json({
    name: 'Usage Metering & Billing Engine',
    endpoints: ['/tenants', '/tenants/:id/usage', '/generate', '/billing/checkout', '/webhooks/stripe', '/pricing'],
  });
});

app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', db: 'ok' });
  } catch {
    res.status(503).json({ status: 'degraded', db: 'unreachable' });
  }
});

app.get('/pricing', (req, res) => {
  res.json({ plans: Object.values(PLANS), pricing: PRICING });
});

app.post('/tenants', async (req, res) => {
  const { name, email } = req.body || {};
  if (!name || !email) return res.status(400).json({ error: 'name and email are required' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'INSERT INTO tenants (name, email) VALUES ($1, $2) RETURNING id, name, email, created_at',
      [name, email],
    );
    await client.query('INSERT INTO subscriptions (tenant_id, plan_code) VALUES ($1, $2)', [rows[0].id, 'free']);
    await client.query('COMMIT');
    res.status(201).json({ tenant: rows[0], plan: 'free' });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') return res.status(409).json({ error: 'A tenant with that email already exists' });
    fail(res, err);
  } finally {
    client.release();
  }
});

app.get('/tenants/:id/usage', async (req, res) => {
  try {
    const report = await meter.usageReport(req.params.id);
    if (!report) return res.status(404).json({ error: 'Tenant not found' });
    res.json(report);
  } catch (err) {
    fail(res, err);
  }
});

// The one dummy billable endpoint: meter it, check quota, price it.
app.post('/generate', async (req, res) => {
  const key = req.headers['idempotency-key'];
  if (!key) return res.status(400).json({ error: 'Idempotency-Key header is required' });

  const { tenant_id, input_tokens = 0, cached_input_tokens = 0, output_tokens = 0, reasoning_tokens = 0 } = req.body || {};
  if (!tenant_id) return res.status(400).json({ error: 'tenant_id is required' });

  const numbers = [input_tokens, cached_input_tokens, output_tokens, reasoning_tokens];
  if (numbers.some((n) => !Number.isInteger(n) || n < 0)) {
    return res.status(400).json({ error: 'token counts must be non-negative integers' });
  }

  try {
    const result = await meter.recordUsage({
      tenantId: tenant_id,
      idempotencyKey: key,
      tokens: { input: input_tokens, cached: cached_input_tokens, output: output_tokens, reasoning: reasoning_tokens },
    });

    if (result.error === 'not_found') return res.status(404).json({ error: 'Tenant not found' });
    if (result.error === 'key_reuse') {
      return res.status(422).json({
        error: 'This idempotency key was already used with a different request body',
      });
    }
    res.status(result.idempotent_replay ? 200 : 201).json(result);
  } catch (err) {
    if (err instanceof meter.QuotaError) {
      return res.status(err.status).json({ error: err.message, ...err.detail });
    }
    fail(res, err);
  }
});

app.post('/billing/checkout', async (req, res) => {
  const { tenant_id } = req.body || {};
  if (!tenant_id) return res.status(400).json({ error: 'tenant_id is required' });

  const tenant = await meter.getTenant(tenant_id).catch(() => null);
  if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

  try {
    const session = await billing.createCheckoutSession(tenant);
    if (!session) {
      return res.status(503).json({
        error: 'Stripe test keys are not configured in this environment.',
        hint: 'Set STRIPE_SECRET_KEY and STRIPE_PRO_PRICE_ID in .env, or POST /billing/checkout/simulate to exercise the signed-webhook path.',
      });
    }
    res.json(session);
  } catch (err) {
    fail(res, err);
  }
});

// Fixture path for environments with no Stripe account: builds a real Stripe event, signs it
// with the webhook secret using the SDK, and posts it through the same verification code.
app.post('/billing/checkout/simulate', async (req, res) => {
  const { tenant_id, event_id } = req.body || {};
  if (!tenant_id) return res.status(400).json({ error: 'tenant_id is required' });
  const tenant = await meter.getTenant(tenant_id).catch(() => null);
  if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

  const event = {
    id: event_id || `evt_sim_${crypto.randomUUID()}`,
    object: 'event',
    type: 'checkout.session.completed',
    data: {
      object: {
        id: `cs_test_${crypto.randomUUID()}`,
        object: 'checkout.session',
        client_reference_id: tenant_id,
        customer: `cus_sim_${tenant_id.slice(0, 8)}`,
        subscription: `sub_sim_${tenant_id.slice(0, 8)}`,
        metadata: { tenant_id },
      },
    },
  };
  const payload = JSON.stringify(event);
  const signature = billing.signPayload(payload);

  const port = PORT;
  const response = await fetch(`http://127.0.0.1:${port}/webhooks/stripe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': signature },
    body: payload,
  });
  res.status(response.status).json({ simulated_event: event.id, webhook_response: await response.json() });
});

app.use((req, res) => {
  res.status(404).json({ error: `No route for ${req.method} ${req.path}` });
});

migrate()
  .then(() => {
    app.listen(PORT, () => console.log(`Metering & billing engine on http://localhost:${PORT}`));
  })
  .catch((err) => {
    console.error('Could not start:', err.message);
    process.exit(1);
  });

module.exports = app;

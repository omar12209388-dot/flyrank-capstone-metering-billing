// Stripe integration, test mode only. Payment truth lives at Stripe; this service only
// mirrors it through signature-verified events.
const Stripe = require('stripe');
const { pool } = require('./db');

const secretKey = process.env.STRIPE_SECRET_KEY || '';
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET || 'whsec_local_test_secret';
const proPriceId = process.env.STRIPE_PRO_PRICE_ID || '';

// The SDK object is only needed for outbound calls (Checkout). Signature verification is
// pure crypto and works without an API key, which is why the webhook path is testable here.
// A placeholder key keeps the SDK object usable for pure-crypto helpers (signing and
// verifying webhook payloads) when no Stripe account is configured.
const stripe = new Stripe(secretKey || 'sk_test_local_placeholder');

function hasStripeKeys() {
  return Boolean(secretKey);
}

async function createCheckoutSession(tenant) {
  if (!secretKey || !proPriceId) return null;
  const session = await stripe.checkout.sessions.create({
    mode: 'subscription',
    customer_email: tenant.email,
    line_items: [{ price: proPriceId, quantity: 1 }],
    success_url: 'http://localhost:3000/billing/success?session_id={CHECKOUT_SESSION_ID}',
    cancel_url: 'http://localhost:3000/billing/cancel',
    metadata: { tenant_id: tenant.id },
    client_reference_id: tenant.id,
  });
  return { id: session.id, url: session.url };
}

function verifyWebhook(rawBody, signature) {
  return stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
}

// The SDK's own signing helper, used by the fixture path so the signature is real.
function signPayload(payload) {
  return stripe.webhooks.generateTestHeaderString({ payload, secret: webhookSecret });
}

// Returns { duplicate: true } when the event id was already processed.
async function handleEvent(event) {
  const inserted = await pool.query(
    `INSERT INTO stripe_events (event_id, type) VALUES ($1, $2)
     ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
    [event.id, event.type],
  );
  if (inserted.rowCount === 0) return { duplicate: true, type: event.type };

  const obj = event.data.object;
  switch (event.type) {
    case 'checkout.session.completed': {
      const tenantId = obj.client_reference_id || (obj.metadata && obj.metadata.tenant_id);
      await pool.query(
        `UPDATE subscriptions
            SET plan_code = 'pro',
                status = 'active',
                stripe_customer_id = COALESCE($2, stripe_customer_id),
                stripe_subscription_id = COALESCE($3, stripe_subscription_id),
                updated_at = now()
          WHERE tenant_id = $1`,
        [tenantId, obj.customer || null, obj.subscription || null],
      );
      return { applied: 'checkout.session.completed', tenant_id: tenantId };
    }
    case 'customer.subscription.updated': {
      const tenantId = (obj.metadata && obj.metadata.tenant_id) || null;
      const planCode = obj.status === 'active' || obj.status === 'trialing' ? 'pro' : 'free';
      if (tenantId) {
        await pool.query(
          `UPDATE subscriptions
              SET plan_code = $2, status = $3, stripe_subscription_id = $4, updated_at = now()
            WHERE tenant_id = $1`,
          [tenantId, planCode, obj.status, obj.id],
        );
      }
      return { applied: 'customer.subscription.updated', tenant_id: tenantId, plan: planCode };
    }
    case 'customer.subscription.deleted': {
      const tenantId = (obj.metadata && obj.metadata.tenant_id) || null;
      if (tenantId) {
        await pool.query(
          `UPDATE subscriptions
              SET plan_code = 'free', status = 'canceled', updated_at = now()
            WHERE tenant_id = $1`,
          [tenantId],
        );
      }
      return { applied: 'customer.subscription.deleted', tenant_id: tenantId, plan: 'free' };
    }
    default:
      return { ignored: event.type };
  }
}

module.exports = { stripe, hasStripeKeys, createCheckoutSession, verifyWebhook, signPayload, handleEvent, webhookSecret };

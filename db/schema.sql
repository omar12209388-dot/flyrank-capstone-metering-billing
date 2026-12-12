-- Data model: plans -> subscriptions -> tenants -> usage events.
-- Money is stored in micro-units (1e-6 USD) as integers. Never floats.

CREATE TABLE IF NOT EXISTS plans (
  code           text PRIMARY KEY,
  name           text NOT NULL,
  api_calls_limit integer NOT NULL,
  tokens_limit    integer NOT NULL,
  price_cents     integer NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS tenants (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  email       text NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS subscriptions (
  tenant_id            uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  plan_code            text NOT NULL REFERENCES plans(code),
  status               text NOT NULL DEFAULT 'active',   -- active | canceled | past_due
  stripe_customer_id   text,
  stripe_subscription_id text,
  period_start         date NOT NULL DEFAULT date_trunc('month', now())::date,
  updated_at           timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS usage_events (
  id              bigserial PRIMARY KEY,
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind            text NOT NULL,                 -- api_call | ai_tokens
  quantity        integer NOT NULL CHECK (quantity >= 0),
  input_tokens    integer NOT NULL DEFAULT 0,
  cached_tokens   integer NOT NULL DEFAULT 0,
  output_tokens   integer NOT NULL DEFAULT 0,
  reasoning_tokens integer NOT NULL DEFAULT 0,
  idempotency_key text NOT NULL,
  request_hash    text NOT NULL,
  cost_micros     bigint NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  -- the whole no-double-charge guarantee, enforced by the database itself:
  -- one api_call row and one ai_tokens row per (tenant, idempotency key), never more
  UNIQUE (tenant_id, idempotency_key, kind)
);

CREATE INDEX IF NOT EXISTS usage_events_tenant_created_idx
  ON usage_events (tenant_id, created_at);

-- Stripe webhook events we have already processed, so a replay changes nothing.
CREATE TABLE IF NOT EXISTS stripe_events (
  event_id     text PRIMARY KEY,
  type         text NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now()
);

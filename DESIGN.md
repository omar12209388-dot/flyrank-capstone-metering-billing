# Design — Usage Metering & Billing Engine

## Problem

A SaaS needs to answer three questions about every customer: how much have they used, what does it cost, and have they hit their plan limits. This service answers them for two usage types (API calls and AI tokens) with exactly-once metering, honest quota boundaries, integer money math, and a Stripe test-mode subscription sync that only trusts signature-verified events.

## Data model

```
plans          code, name, api_calls_limit, tokens_limit, price_cents
tenants        id (uuid), name, email, created_at
subscriptions  tenant_id -> tenants, plan_code -> plans, status,
               stripe_customer_id, stripe_subscription_id, period_start
usage_events   id, tenant_id, kind ('api_call' | 'ai_tokens'), quantity,
               input_tokens, cached_tokens, output_tokens, reasoning_tokens,
               idempotency_key, request_hash, cost_micros, created_at
               UNIQUE (tenant_id, idempotency_key, kind)
stripe_events  event_id PRIMARY KEY, type, processed_at
```

Two unique constraints carry the correctness: `usage_events (tenant_id, idempotency_key, kind)` makes a duplicate insert impossible at the database level rather than in application logic, and `stripe_events (event_id)` makes a replayed webhook a no-op.

## API surface

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/tenants` | create a tenant on the Free plan |
| GET | `/tenants/:id/usage` | current period usage, limits, remaining, cost |
| POST | `/generate` | the one dummy billable endpoint: `Idempotency-Key` header + token counts → meter, check quota, price |
| POST | `/billing/checkout` | Stripe Checkout session (test mode) |
| POST | `/billing/checkout/simulate` | fixture path: emits a real, SDK-signed `checkout.session.completed` through the webhook |
| POST | `/webhooks/stripe` | verify signature, deduplicate event, sync plan |
| GET | `/pricing` | plans and pinned pricing constants |

Status codes: `201` recorded, `200` idempotent replay, `400` bad input or bad signature, `404` unknown tenant, `409` duplicate email, `422` idempotency key reused with a different body, `429` API-call quota exceeded, `402` token quota exceeded or inactive subscription.

## Layers

```
routes (src/server.js)      HTTP, status codes, validation
meter  (src/meter.js)       quota check, idempotent write, cost, rollups
billing(src/billing.js)     Stripe checkout, signature verification, event apply
db     (src/db.js)          pool + migration + plan upsert
config (src/config.js)      plans and pricing constants, integer nano-USD math
```

## Money math

All amounts are integers. Token prices are pinned in `src/config.js` as nano-USD per token (input 3000, cached input 300, output 15000, API call 500000), so a total is exact integer arithmetic with no float rounding. Reasoning tokens are added to output tokens before pricing, because reasoning is output the model produced. Cost is stored per event in micro-USD and reported as both micros and a USD string.

## Non-goal

No invoicing, proration or overage billing in the core. Usage beyond the plan is refused with `429`/`402`, never billed; the plan is to keep the money path provably correct rather than add revenue features that need their own tests.

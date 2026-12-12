# Usage Metering & Billing Engine

The service every SaaS needs: how much has this customer used, what does it cost, and have they hit their limit?

Two usage types (API calls and AI tokens), two plans (Free and Pro), exactly-once metering, honest quota boundaries, integer money math, and a Stripe test-mode subscription sync that only trusts signature-verified events.

FlyRank AI Internship — Backend AI Engineering capstone.

## Architecture

```
                    ┌──────────────────────────────────────────────┐
   client ────────► │ POST /generate   Idempotency-Key: <uuid>      │
                    │      │                                       │
                    │      ▼                                       │
                    │  meter.record()                              │
                    │      ├─ key already used?  → return original │  (200, no write)
                    │      ├─ quota check  ─────► 429 / 402        │
                    │      ├─ price (integer nano-USD)             │
                    │      └─ INSERT api_call + ai_tokens          │
                    │            UNIQUE (tenant, key, kind)        │
                    └───────────────┬──────────────────────────────┘
                                    │
                    ┌───────────────▼──────────────┐
   client ────────► │ GET /tenants/:id/usage       │  rollup → used / limit / cost
                    └──────────────────────────────┘

   Stripe (test mode) ──signed webhook──► POST /webhooks/stripe
                                             ├─ verify signature  → 400 if forged
                                             ├─ event id seen?    → ignored
                                             └─ update plan/status
```

Layers: `src/server.js` (HTTP) → `src/meter.js` (quota, idempotent write, cost) → `src/billing.js` (Stripe) → `src/db.js` (pool, migration). Plans and prices live in `src/config.js`. The design is written out in [DESIGN.md](DESIGN.md); proofs for every requirement are in [EVIDENCE.md](EVIDENCE.md); how it was built, including where AI helped, is in [BUILDLOG.md](BUILDLOG.md).

## Run it

Needs Node 20+ and a PostgreSQL database. One command starts the API (it creates its own tables and plan rows on boot):

```bash
cp .env.example .env      # set DATABASE_URL (and Stripe keys if you have them)
npm install
npm start                 # http://localhost:3000
```

Seed two demo tenants (one Free, one Pro) and some usage:

```bash
npm run seed
```

Prove it end to end — idempotency, quota boundaries, cost math, signed webhooks, replay:

```bash
npm run check
```

`npm run check` prints one line per proof and needs the server running. `capstone.yaml` lists the same commands for the evaluator.

## Plans and pricing (pinned in `src/config.js`)

| Plan | API calls / month | AI tokens / month | Price |
| --- | --- | --- | --- |
| Free | 1,000 | 100,000 | $0 |
| Pro | 50,000 | 5,000,000 | $49 |

| Metered item | Rate | Per |
| --- | --- | --- |
| API call | $0.0005 | call |
| Input tokens | $3.00 | 1M tokens |
| Cached input tokens | $0.30 | 1M tokens |
| Output tokens | $15.00 | 1M tokens |
| Reasoning tokens | $15.00 (billed as output) | 1M tokens |

All money is integer arithmetic in nano-USD, stored per event in micro-USD, never a float.

## Endpoints

| Method | Path | What it does | Codes |
| --- | --- | --- | --- |
| GET | `/health` | database ping | 200 / 503 |
| GET | `/pricing` | plans and pricing constants | 200 |
| POST | `/tenants` | create a tenant on Free | 201, 400, 409 |
| GET | `/tenants/:id/usage` | usage, limits, remaining, cost for the period | 200, 404 |
| POST | `/generate` | the dummy billable endpoint; requires `Idempotency-Key` | 201, 200 (replay), 400, 404, 422, 429, 402 |
| POST | `/billing/checkout` | Stripe Checkout session (test mode) | 200, 404, 503 when keys absent |
| POST | `/billing/checkout/simulate` | emits an SDK-signed `checkout.session.completed` through the webhook | 200 |
| POST | `/webhooks/stripe` | verify, deduplicate, apply | 200, 400 |

A real exchange:

```
$ curl -s -X POST localhost:3000/generate -H 'content-type: application/json' \
    -H 'Idempotency-Key: 6a1e…' -d '{"tenant_id":"…","input_tokens":700,"cached_input_tokens":200,"output_tokens":300,"reasoning_tokens":50}'
{"idempotent_replay":false,"plan":"free","recorded":{"api_calls":1,"tokens":1250,"breakdown":{"input":700,"cached":200,"output":300,"reasoning":50}},
 "cost":{"micros":7910,"usd":"0.00791"},"period":{"calls":1,"tokens":1250,"cost_micros":7910}}

# same key again
{"idempotent_replay":true,…,"note":"This idempotency key was already recorded; nothing new was written."}
```

## Stripe

Test mode only, and no card is ever involved. With `STRIPE_SECRET_KEY` and `STRIPE_PRO_PRICE_ID` set, `POST /billing/checkout` creates a real Checkout session and `stripe listen --forward-to localhost:3000/webhooks/stripe` delivers the events. Without keys, `POST /billing/checkout/simulate` builds a real event, signs it with the SDK's own signing helper and the webhook secret, and posts it through the same verification code — which is how the signature, dedupe and plan-sync paths are proven in EVIDENCE.md.

## Limitations (honest)

- Checkout against the live Stripe API is untested here: it needs a Stripe test account and its keys, which this build did not create. The webhook half is proven with real signatures.
- No invoicing, proration or overage billing: usage beyond the plan is refused with 429/402, never billed. That is a deliberate non-goal, not an oversight.
- The idempotency race is enforced by a database unique index; the collision path is written but not exercised with parallel requests.
- Usage is aggregated per calendar month from `created_at`; a subscription that changes plan mid-month keeps its earlier usage in the same period, which is fine for this scope and wrong for real proration.
- There is no authentication on the admin endpoints (`/tenants`, `/billing/checkout`): this is a service surface, not a public API, and adding tenant auth is the next step before it faces the internet.

## Files

| File | What it is |
| --- | --- |
| `db/schema.sql` | the data model, including the two unique constraints that carry correctness |
| `src/config.js` | plans and pinned pricing, integer money math |
| `src/meter.js` | quota check, idempotent record, cost, rollups |
| `src/billing.js` | Stripe checkout, signature verification, event apply |
| `src/server.js` | routes and status codes |
| `scripts/seed.js` | demo tenants |
| `scripts/selfcheck.js` | the proofs, printed as a transcript |
| `DESIGN.md`, `EVIDENCE.md`, `BUILDLOG.md`, `capstone.yaml` | design doc, proofs, build log, evaluator manifest |

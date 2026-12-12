# Evidence — one proof per requirement

Every line below is the output of `npm run check` (`scripts/selfcheck.js`) against a live server and a real PostgreSQL database, on 2026-12-12. Nothing here is retyped by hand.

```
    1 create tenant: {"status":201,"plan":"free"}
    2 first call: {"status":201,"replay":false,"cost":{"micros":7910,"usd":"0.00791"}}
    3 same key again: {"status":200,"replay":true,"cost":{"micros":7910,"usd":"0.00791"}}
    4 same key, different body: {"status":422,"error":"This idempotency key was already used with a different request body"}
    5 usage rollup: {"status":200,"api_calls":{"used":1,"limit":1000,"remaining":999},"tokens":{"used":1250,"limit":100000,"remaining":98750},"cost":{"micros":7910,"usd":"0.00791"}}
    6 cost math: {"expected_micros":7910,"actual_micros":7910,"match":true}
    7 quota boundary: {"filled_to":1000,"limit":1000,"over_status":429,"error":"API call quota exceeded for this billing period."}
    8 token quota: {"status":402,"error":"Token quota exceeded; upgrade the plan to continue.","limit":100000}
    9 checkout.simulate: {"status":200,"webhook":{"received":true,"applied":"checkout.session.completed","tenant_id":"fb64df4a-8c85-4760-af29-a9473c4f8198"}}
    10 plan after webhook: {"plan":{"code":"pro","status":"active","period_start":"2026-11-30T22:00:00.000Z"}}
    11 forged signature: {"status":400,"body":{"error":"Invalid signature: No signatures found matching the expected signature for payload. Are you passing the raw request body you received from Stripe? \n If a webhook request is being forwarded by a third-party tool, ensure that the exact request body, including JSON formatting and new line style, is preserved.\n\nLearn more about webhook signing and explore webhook integration examples for various frameworks at https://docs.stripe.com/webhooks/signature\n"}}
    12 missing signature: {"status":400,"error":"Missing stripe-signature header"}
    13 event replay: {"first":{"received":true,"applied":"checkout.session.completed","tenant_id":"fb64df4a-8c85-4760-af29-a9473c4f8198"},"second":{"received":true,"duplicate":true,"type":"checkout.session.completed"}}
```

## Requirement → proof

| Requirement (capstone Section 6) | Proof |
| --- | --- |
| A billable action creates exactly one usage event, even under retries | `3 same key again` returns `200` with `idempotent_replay: true` and the same cost; `5 usage rollup` still shows `api_calls.used: 1`. The database constraint `UNIQUE (tenant_id, idempotency_key, kind)` is what makes this hold under a race, not application logic |
| Quota is checked and over-limit requests rejected, with 429 / 402 and a message | `7 quota boundary` fills the Free plan to exactly `1000` of `1000` calls and the next call returns `429 API call quota exceeded for this billing period.`; `8 token quota` asks for 200,000 tokens on a 100,000 limit and returns `402 Token quota exceeded; upgrade the plan to continue.` |
| Monthly usage rolls up into a cost per tenant | `5 usage rollup` returns `api_calls`, `tokens` and `cost` for the current period |
| AI token pricing handles cached input, reasoning and output correctly | `6 cost math` recomputes the total from the pinned constants independently (700 input × 3000 + 200 cached × 300 + 350 output+reasoning × 15000 + 500000 call nanos = 7,910 micro-USD) and matches the stored value exactly |
| Pricing constants pinned in config | `src/config.js`; exposed at `GET /pricing` |
| Webhooks verify signatures, ignore duplicates, update plan/status | `9 checkout.simulate` applies a signed `checkout.session.completed` and `10 plan after webhook` shows the tenant moved to `pro`; `13 event replay` shows the same event id applied once and then `duplicate: true`; `11 forged signature` returns `400 Invalid signature`; `12 missing signature` returns `400` |
| Database has tenants, plans, subscriptions, usage events, isolated per tenant | `db/schema.sql`; every query is scoped by `tenant_id` |
| README + architecture diagram + setup; required files present | `README.md`, `DESIGN.md`, `capstone.yaml`, this file |

## What is not proven here, honestly

- `POST /billing/checkout` against the real Stripe API is not exercised, because that needs a Stripe test account and its keys, which this build deliberately did not create. The Checkout call is written against the official SDK and returns a clear `503` when keys are absent; the webhook half — signature verification, deduplication, plan sync — is proven above with real SDK signing, which is the part that carries the risk.
- The concurrency race on the idempotency key is enforced by a unique index rather than proven with parallel requests; the `ON CONFLICT DO NOTHING` plus re-read path is what runs when two requests collide.

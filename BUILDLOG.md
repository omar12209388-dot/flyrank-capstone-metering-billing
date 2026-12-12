# Build log

Honest record of how this was built and where AI helped.

## Approach

Built phase by phase, in the order the capstone brief lays out: design doc first (`DESIGN.md`), then the metering and quota core, then Stripe, then cost rollups and documentation. Each phase was run before the next one started; nothing in `EVIDENCE.md` is a claim I did not see print.

## Where AI helped

- Drafting the initial schema and the shape of `meter.record()` (quota check → idempotent insert → cost).
- Writing the self-check script that produces the EVIDENCE transcript.
- Reviewing my own wording in this README and the design doc.

## Where it was wrong, and what I changed

- The first version looked up the Stripe signing helpers at `stripe/lib/Webhooks`, which the current SDK no longer exports; the server crashed on boot with `ERR_PACKAGE_PATH_NOT_EXPORTED`. Fixed by using `stripe.webhooks.constructEvent` and `stripe.webhooks.generateTestHeaderString` from the SDK instance.
- The first idempotency design checked for an existing key in application code and then inserted. That is a race: two requests can both find nothing and both insert. Replaced with a database unique constraint plus `ON CONFLICT DO NOTHING` and a re-read of the winning row.
- The first cost function used floating point dollars. Replaced with integer nano-USD arithmetic throughout, because a billing total that drifts by a rounding error is a bug you cannot explain to a customer.

## What I would do next

Parallel-request test for the idempotency race, a real Stripe test-mode checkout run, and tenant authentication on the admin routes.

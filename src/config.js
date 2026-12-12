// Pricing and plans, pinned in one place. Money is integer nano-USD internally
// (1 nano = 1e-9 USD) so no float ever touches a total.
const NANO_PER_USD = 1_000_000_000n;

const PRICING = {
  // per-token rates in nano-USD, from published per-million-token prices
  ai_input_per_token_nanos: 3000n, // $3.00 / 1M tokens
  ai_cached_input_per_token_nanos: 300n, // $0.30 / 1M tokens
  ai_output_per_token_nanos: 15000n, // $15.00 / 1M tokens
  api_call_nanos: 500_000n, // $0.0005 per billable call
};

const PLANS = {
  free: { code: 'free', name: 'Free', api_calls_limit: 1000, tokens_limit: 100000, price_cents: 0 },
  pro: { code: 'pro', name: 'Pro', api_calls_limit: 50000, tokens_limit: 5000000, price_cents: 4900 },
};

// Reasoning tokens are billed at the output rate: they are output the model produced.
function tokenCostNanos({ input = 0, cached = 0, output = 0, reasoning = 0 }) {
  return (
    BigInt(input) * PRICING.ai_input_per_token_nanos +
    BigInt(cached) * PRICING.ai_cached_input_per_token_nanos +
    BigInt(output + reasoning) * PRICING.ai_output_per_token_nanos
  );
}

const nanosToMicros = (nanos) => Number((nanos + 500n) / 1000n);
const nanosToUsd = (nanos) => {
  const whole = nanos / NANO_PER_USD;
  const frac = (nanos % NANO_PER_USD).toString().padStart(9, '0').replace(/0+$/, '') || '0';
  return `${whole}.${frac}`;
};

module.exports = { PRICING, PLANS, tokenCostNanos, nanosToMicros, nanosToUsd };

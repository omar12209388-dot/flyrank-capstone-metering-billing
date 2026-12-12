// The metering path: quota check, idempotent record, cost. One place, so the rules
// cannot drift between endpoints.
const crypto = require('node:crypto');
const { pool } = require('./db');
const { tokenCostNanos, nanosToMicros, nanosToUsd, PRICING } = require('./config');

class QuotaError extends Error {
  constructor(status, message, detail) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

const hashRequest = (body) => crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');

async function getTenant(tenantId) {
  const { rows } = await pool.query(
    `SELECT t.id, t.name, t.email, s.plan_code, s.status, s.period_start, p.api_calls_limit, p.tokens_limit
       FROM tenants t
       JOIN subscriptions s ON s.tenant_id = t.id
       JOIN plans p ON p.code = s.plan_code
      WHERE t.id = $1`,
    [tenantId],
  );
  return rows[0] || null;
}

async function periodUsage(tenantId) {
  const { rows } = await pool.query(
    `SELECT
       COALESCE(SUM(CASE WHEN kind = 'api_call' THEN quantity ELSE 0 END), 0)::int AS calls,
       COALESCE(SUM(CASE WHEN kind = 'ai_tokens'
                    THEN input_tokens + cached_tokens + output_tokens + reasoning_tokens
                    ELSE 0 END), 0)::int AS tokens,
       COALESCE(SUM(cost_micros), 0)::bigint AS cost_micros
     FROM usage_events
     WHERE tenant_id = $1
       AND created_at >= date_trunc('month', now())`,
    [tenantId],
  );
  const row = rows[0];
  return { calls: row.calls, tokens: row.tokens, cost_micros: Number(row.cost_micros) };
}

async function findEvent(tenantId, idempotencyKey) {
  const { rows } = await pool.query(
    `SELECT kind, quantity, input_tokens, cached_tokens, output_tokens, reasoning_tokens,
            request_hash, cost_micros, created_at
       FROM usage_events
      WHERE tenant_id = $1 AND idempotency_key = $2
      ORDER BY id`,
    [tenantId, idempotencyKey],
  );
  return rows;
}

// Record one billable request: one api_call event and one ai_tokens event, both under
// the caller's idempotency key, after the quota check. Replaying the same key returns
// the original result instead of writing anything.
async function recordUsage({ tenantId, idempotencyKey, tokens }) {
  const tenant = await getTenant(tenantId);
  if (!tenant) return { error: 'not_found' };
  if (tenant.status !== 'active') {
    throw new QuotaError(402, 'Subscription is not active; a payment or upgrade is required.', {
      plan: tenant.plan_code,
      status: tenant.status,
    });
  }

  const requestHash = hashRequest({ tokens });
  const existing = await findEvent(tenantId, idempotencyKey);
  if (existing.length > 0) {
    if (existing[0].request_hash !== requestHash) {
      return { error: 'key_reuse' };
    }
    return replayResult(existing, tenant);
  }

  const usage = await periodUsage(tenantId);
  const requestedTokens =
    tokens.input + tokens.cached + tokens.output + tokens.reasoning;

  if (usage.calls + 1 > tenant.api_calls_limit) {
    throw new QuotaError(429, 'API call quota exceeded for this billing period.', {
      used: usage.calls,
      limit: tenant.api_calls_limit,
      plan: tenant.plan_code,
    });
  }
  if (usage.tokens + requestedTokens > tenant.tokens_limit) {
    throw new QuotaError(402, 'Token quota exceeded; upgrade the plan to continue.', {
      used: usage.tokens,
      limit: tenant.tokens_limit,
      plan: tenant.plan_code,
    });
  }

  const tokenCost = tokenCostNanos(tokens);
  const callCost = PRICING.api_call_nanos;
  const costNanos = tokenCost + callCost;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const call = await client.query(
      `INSERT INTO usage_events (tenant_id, kind, quantity, idempotency_key, request_hash, cost_micros)
       VALUES ($1, 'api_call', 1, $2, $3, $4)
       ON CONFLICT (tenant_id, idempotency_key, kind) DO NOTHING
       RETURNING id`,
      [tenantId, idempotencyKey, requestHash, nanosToMicros(callCost)],
    );
    const tokenRow = await client.query(
      `INSERT INTO usage_events
         (tenant_id, kind, quantity, input_tokens, cached_tokens, output_tokens, reasoning_tokens,
          idempotency_key, request_hash, cost_micros)
       VALUES ($1, 'ai_tokens', $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (tenant_id, idempotency_key, kind) DO NOTHING
       RETURNING id`,
      [
        tenantId,
        requestedTokens,
        tokens.input,
        tokens.cached,
        tokens.output,
        tokens.reasoning,
        idempotencyKey,
        requestHash,
        nanosToMicros(tokenCost),
      ],
    );
    await client.query('COMMIT');

    // Someone else won the race on this key: return what they recorded.
    if (call.rowCount === 0 || tokenRow.rowCount === 0) {
      const rows = await findEvent(tenantId, idempotencyKey);
      return replayResult(rows, tenant);
    }
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') {
      const rows = await findEvent(tenantId, idempotencyKey);
      return replayResult(rows, tenant);
    }
    throw err;
  } finally {
    client.release();
  }

  return {
    idempotent_replay: false,
    tenant_id: tenantId,
    plan: tenant.plan_code,
    recorded: {
      api_calls: 1,
      tokens: requestedTokens,
      breakdown: tokens,
    },
    cost: { micros: nanosToMicros(costNanos), usd: nanosToUsd(costNanos) },
    period: await periodUsage(tenantId),
  };
}

function replayResult(rows, tenant) {
  const tokenRow = rows.find((r) => r.kind === 'ai_tokens') || { input_tokens: 0, cached_tokens: 0, output_tokens: 0, reasoning_tokens: 0 };
  const costMicros = rows.reduce((sum, r) => sum + Number(r.cost_micros), 0);
  return {
    idempotent_replay: true,
    tenant_id: tenant.id,
    plan: tenant.plan_code,
    recorded: {
      api_calls: rows.filter((r) => r.kind === 'api_call').length,
      tokens:
        tokenRow.input_tokens + tokenRow.cached_tokens + tokenRow.output_tokens + tokenRow.reasoning_tokens,
      breakdown: {
        input: tokenRow.input_tokens,
        cached: tokenRow.cached_tokens,
        output: tokenRow.output_tokens,
        reasoning: tokenRow.reasoning_tokens,
      },
    },
    cost: { micros: costMicros, usd: nanosToUsd(BigInt(costMicros) * 1000n) },
    note: 'This idempotency key was already recorded; nothing new was written.',
  };
}

async function usageReport(tenantId) {
  const tenant = await getTenant(tenantId);
  if (!tenant) return null;
  const usage = await periodUsage(tenantId);
  return {
    tenant: { id: tenant.id, name: tenant.name, email: tenant.email },
    plan: { code: tenant.plan_code, status: tenant.status, period_start: tenant.period_start },
    api_calls: {
      used: usage.calls,
      limit: tenant.api_calls_limit,
      remaining: Math.max(0, tenant.api_calls_limit - usage.calls),
    },
    tokens: {
      used: usage.tokens,
      limit: tenant.tokens_limit,
      remaining: Math.max(0, tenant.tokens_limit - usage.tokens),
    },
    cost: { micros: usage.cost_micros, usd: nanosToUsd(BigInt(usage.cost_micros) * 1000n) },
  };
}

module.exports = { recordUsage, usageReport, getTenant, periodUsage, QuotaError, hashRequest };

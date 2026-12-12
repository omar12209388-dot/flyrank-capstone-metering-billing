// Demo data: one Free tenant and one Pro tenant, plus a little usage so /usage has numbers.
const { migrate, pool } = require('../src/db');

async function main() {
  await migrate();

  const demo = [
    { name: 'Acme Free', email: 'free@example.com', plan: 'free' },
    { name: 'Acme Pro', email: 'pro@example.com', plan: 'pro' },
  ];

  for (const d of demo) {
    const { rows } = await pool.query(
      `INSERT INTO tenants (name, email) VALUES ($1, $2)
       ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
      [d.name, d.email],
    );
    const tenantId = rows[0].id;
    await pool.query(
      `INSERT INTO subscriptions (tenant_id, plan_code) VALUES ($1, $2)
       ON CONFLICT (tenant_id) DO UPDATE SET plan_code = EXCLUDED.plan_code`,
      [tenantId, d.plan],
    );
    await pool.query('DELETE FROM usage_events WHERE tenant_id = $1', [tenantId]);
    await pool.query(
      `INSERT INTO usage_events
         (tenant_id, kind, quantity, input_tokens, cached_tokens, output_tokens, reasoning_tokens,
          idempotency_key, request_hash, cost_micros)
       VALUES ($1, 'ai_tokens', $2, $3, $4, $5, $6, $7, $8, $9)`,
      [tenantId, 700 + 200 + 300, 700, 200, 300, 0, `seed-${d.plan}`, 'seed', 0],
    );
    console.log(`${d.plan} tenant ${tenantId} (${d.email})`);
  }

  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM tenants');
  console.log(`tenants: ${rows[0].n}`);
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

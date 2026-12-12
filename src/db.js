const fs = require('node:fs/promises');
const path = require('node:path');
const { Pool } = require('pg');
const { PLANS } = require('./config');

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('DATABASE_URL is not set. Copy .env.example to .env first.');
  process.exit(1);
}

const pool = new Pool({ connectionString });

async function migrate() {
  const sql = await fs.readFile(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8');
  await pool.query(sql);
  for (const plan of Object.values(PLANS)) {
    await pool.query(
      `INSERT INTO plans (code, name, api_calls_limit, tokens_limit, price_cents)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (code) DO UPDATE SET
         name = EXCLUDED.name,
         api_calls_limit = EXCLUDED.api_calls_limit,
         tokens_limit = EXCLUDED.tokens_limit,
         price_cents = EXCLUDED.price_cents`,
      [plan.code, plan.name, plan.api_calls_limit, plan.tokens_limit, plan.price_cents],
    );
  }
}

module.exports = { pool, migrate };

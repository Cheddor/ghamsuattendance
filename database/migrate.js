const fs = require('node:fs/promises');
const path = require('node:path');
const pool = require('../config/db');

async function migrate() {
  const migrationsDir = path.join(__dirname, 'migrations');
  const files = (await fs.readdir(migrationsDir))
    .filter((file) => file.endsWith('.sql'))
    .sort();

  if (!files.length) throw new Error('No SQL migrations were found.');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Prevent two application instances from applying the same migration at once.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('ghamsu-attendance:migrations'))");
    if (process.env.OWNER_EMAIL) {
      await client.query("SELECT set_config('app.owner_email', $1, TRUE)", [process.env.OWNER_EMAIL.trim().toLowerCase()]);
    }
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version VARCHAR(255) PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);

    for (const file of files) {
      const applied = await client.query('SELECT 1 FROM schema_migrations WHERE version = $1', [file]);
      if (applied.rowCount) {
        console.log(`[MIGRATION] Skipping ${file}; already applied.`);
        continue;
      }

      const sql = await fs.readFile(path.join(migrationsDir, file), 'utf8');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
      console.log(`[MIGRATION] Applied ${file}.`);
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

migrate().catch((error) => {
  console.error('[MIGRATION] Failed:', error.message);
  process.exitCode = 1;
});

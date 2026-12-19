const bcrypt = require('bcrypt');
const pool = require('../config/db');

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} must be set before running db:seed.`);
  return value;
}

async function seed() {
  const fullName = process.env.SEED_MEMBER_NAME || 'Demo Member';
  const email = required('SEED_MEMBER_EMAIL').trim().toLowerCase();
  const password = required('SEED_MEMBER_PASSWORD');
  const hashedPassword = await bcrypt.hash(password, 12);

  await pool.query(`
    INSERT INTO members (full_name, email, password)
    VALUES ($1, $2, $3)
    ON CONFLICT (email) DO UPDATE
      SET full_name = EXCLUDED.full_name,
          password = EXCLUDED.password
  `, [fullName, email, hashedPassword]);

  console.log(`[SEED] Member available: ${email}`);
}

seed()
  .catch((error) => {
    console.error('[SEED] Failed:', error.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());

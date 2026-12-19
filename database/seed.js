const bcrypt = require('bcrypt');
const pool = require('../config/db');

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} must be set before running db:seed.`);
  return value;
}

async function seed() {
  const adminEmail = required('ADMIN_EMAIL').trim().toLowerCase();
  const adminPassword = required('ADMIN_PASSWORD');
  const fullName = process.env.SEED_MEMBER_NAME || 'Demo Member';
  const email = required('SEED_MEMBER_EMAIL').trim().toLowerCase();
  const password = required('SEED_MEMBER_PASSWORD');
  const hashedPassword = await bcrypt.hash(password, 12);
  const hashedAdminPassword = await bcrypt.hash(adminPassword, 12);

  await pool.query(`
    INSERT INTO admins (email, password, is_active)
    VALUES ($1, $2, TRUE)
    ON CONFLICT (email) DO UPDATE
      SET password = EXCLUDED.password,
          is_active = TRUE,
          updated_at = CURRENT_TIMESTAMP
  `, [adminEmail, hashedAdminPassword]);
  console.log(`[SEED] Admin available: ${adminEmail}`);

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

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

  const seededAdmin = await pool.query(`
    INSERT INTO admins (email, password, is_active, is_approved)
    VALUES ($1, $2, TRUE, TRUE)
    ON CONFLICT (email) DO UPDATE
      SET password = EXCLUDED.password,
          is_active = TRUE,
          is_approved = TRUE,
          updated_at = CURRENT_TIMESTAMP
    RETURNING id
  `, [adminEmail, hashedAdminPassword]);
  await pool.query("DELETE FROM session WHERE sess->>'adminId' = $1", [String(seededAdmin.rows[0].id)]);
  const ownerEmail = (process.env.OWNER_EMAIL || 'kwofieraymond102@gmail.com').trim().toLowerCase();
  if (process.env.OWNER_EMAIL && ownerEmail !== adminEmail) {
    await pool.query(`
      INSERT INTO admins (email, password, is_active, is_approved)
      VALUES ($1, $2, TRUE, TRUE)
      ON CONFLICT (email) DO NOTHING
    `, [ownerEmail, hashedAdminPassword]);
  }
  const configuredOwner = await pool.query('SELECT id FROM admins WHERE LOWER(email) = $1', [ownerEmail]);
  if (configuredOwner.rowCount) {
    await pool.query(`
      UPDATE admins
      SET is_owner = (id = $1),
          is_active = CASE WHEN id = $1 THEN TRUE ELSE is_active END,
          is_approved = CASE WHEN id = $1 THEN TRUE ELSE is_approved END,
          updated_at = CURRENT_TIMESTAMP
    `, [configuredOwner.rows[0].id]);
  } else {
    const firstAdmin = await pool.query('SELECT id FROM admins ORDER BY id LIMIT 1');
    if (firstAdmin.rowCount) {
      await pool.query(`
        UPDATE admins
        SET is_owner = (id = $1),
            is_active = CASE WHEN id = $1 THEN TRUE ELSE is_active END,
            is_approved = CASE WHEN id = $1 THEN TRUE ELSE is_approved END,
            updated_at = CURRENT_TIMESTAMP
      `, [firstAdmin.rows[0].id]);
    }
  }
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

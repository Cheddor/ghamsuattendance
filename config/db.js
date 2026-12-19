const { Pool } = require('pg');
require('dotenv').config();

const pool = new Pool({
    user: process.env.DB_USER,
    host: process.env.DB_HOST,
    database: process.env.DB_NAME,
    password: process.env.DB_PASSWORD,
    port: process.env.DB_PORT,
    max: Number(process.env.DB_POOL_MAX || 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
});

pool.on('error', (error) => {
    console.error('[DATABASE] Unexpected idle client error:', error.message);
});

async function checkDatabaseConnection() {
    const result = await pool.query('SELECT NOW() AS now');
    return result.rows[0].now;
}

module.exports = pool;
module.exports.checkDatabaseConnection = checkDatabaseConnection;

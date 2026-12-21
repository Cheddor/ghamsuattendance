const { Pool } = require('pg');
require('dotenv').config();

const useSsl = process.env.DB_SSL === 'true' || process.env.NODE_ENV === 'production' && process.env.DB_SSL !== 'false';
const poolConfig = process.env.DATABASE_URL
    ? { connectionString: process.env.DATABASE_URL }
    : {
        user: process.env.DB_USER,
        host: process.env.DB_HOST,
        database: process.env.DB_NAME,
        password: process.env.DB_PASSWORD,
        port: process.env.DB_PORT,
    };

const pool = new Pool({
    ...poolConfig,
    ...(useSsl ? {
        ssl: {
            rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false',
        },
    } : {}),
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

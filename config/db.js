const { Pool } = require('pg');
require('dotenv').config();

// Create a new connection pool using the details from your .env file
const pool = new Pool({
    user: process.env.DB_USER,
    host: process.env.DB_HOST,
    database: process.env.DB_NAME,
    password: process.env.DB_PASSWORD,
    port: process.env.DB_PORT,
});

// Export the pool so other files can use it to query the database
module.exports = pool;
require('dotenv').config();
const { Pool } = require('pg');

const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.PGSSL === 'false' ? false : { rejectUnauthorized: false }
    })
  : new Pool({
      user: process.env.PGUSER || 'postgres',
      host: process.env.PGHOST || 'localhost',
      database: process.env.PGDATABASE || 'membersinchurch',
      password: process.env.PGPASSWORD || '',
      port: Number(process.env.PGPORT || 5432),
      ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : false
    });

module.exports = pool;

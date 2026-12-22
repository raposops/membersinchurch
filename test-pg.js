const pool = require('./db_postgres');

(async () => {
  try {
    const res = await pool.query('SELECT current_database() AS db, count(*) AS total_admins FROM public.admins');
    console.log('OK — Conectado ao PostgreSQL/Supabase!', res.rows[0]);
    await pool.end();
    process.exit(0);
  } catch (err) {
    console.error('ERRO Node->Postgres:', err.message || err);
    process.exit(1);
  }
})();

'use strict';
/* WAR ZONE INDIA storage.
   - No DATABASE_URL: data lives in one JSON file (DATA_FILE). On Render's free plan that file is wiped on every deploy/restart,
     so use this only for local testing or together with a Render persistent disk (set DATA_FILE=/var/data/data.json).
   - With DATABASE_URL (PostgreSQL, e.g. Neon/Supabase/Render Postgres): everything is stored in the database.
     Numeric UIDs and usernames are ALSO enforced unique by the database itself (table wzi_uids, PRIMARY KEY + UNIQUE). */
const fs = require('fs');

function fileStore(DATA) {
  return {
    kind: 'file',
    async load() { try { return JSON.parse(fs.readFileSync(DATA, 'utf8')); } catch (e) { return {}; } },
    async save(db) { fs.writeFileSync(DATA + '.tmp', JSON.stringify(db)); fs.renameSync(DATA + '.tmp', DATA); },
    async reserve() { return 'ok'; },          // the server already checked its in-memory indexes (single process)
    async syncUids() {}
  };
}

function pgStore(url, DATA) {
  const { Pool } = require('pg');
  const local = /localhost|127\.0\.0\.1|sslmode=disable/.test(url);
  const pool = new Pool({ connectionString: url, ssl: local ? false : { rejectUnauthorized: false }, max: 4 });
  let chain = Promise.resolve();
  return {
    kind: 'postgres',
    async load() {
      await pool.query('CREATE TABLE IF NOT EXISTS wzi_kv(k TEXT PRIMARY KEY, v JSONB NOT NULL, updated TIMESTAMPTZ DEFAULT now())');
      await pool.query('CREATE TABLE IF NOT EXISTS wzi_uids(uid BIGINT PRIMARY KEY, username_key TEXT NOT NULL UNIQUE, created TIMESTAMPTZ DEFAULT now())');
      const r = await pool.query("SELECT v FROM wzi_kv WHERE k='db'");
      let db = r.rows[0] ? r.rows[0].v : null;
      if (!db) { try { db = JSON.parse(fs.readFileSync(DATA, 'utf8')); console.log('Imported existing data file into the database'); } catch (e) { db = {}; } }
      const m = await pool.query('SELECT COALESCE(MAX(uid),0)::text AS m FROM wzi_uids');
      db.nextUid = Math.max(+db.nextUid || 0, +m.rows[0].m + 1);   // never re-issue a UID the database already knows
      return db;
    },
    save(db) {    // writes are queued so two saves can never overlap
      const body = JSON.stringify(db);
      chain = chain.then(() => pool.query("INSERT INTO wzi_kv(k,v) VALUES('db',$1) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v, updated=now()", [body]));
      chain = chain.catch(e => { console.error('db save failed', e.message); });
      return chain;
    },
    async reserve(uid, key) {
      try { await pool.query('INSERT INTO wzi_uids(uid,username_key) VALUES($1,$2)', [uid, key]); return 'ok'; }
      catch (e) { if (e.code === '23505') return /pkey/.test(e.constraint || '') ? 'uid' : 'name'; throw e; }
    },
    async syncUids(users) {
      for (const k of Object.keys(users)) await pool.query('INSERT INTO wzi_uids(uid,username_key) VALUES($1,$2) ON CONFLICT DO NOTHING', [users[k].uid, k]).catch(e => console.error('uid sync', e.message));
    }
  };
}

module.exports = function (DATA) { return process.env.DATABASE_URL ? pgStore(process.env.DATABASE_URL, DATA) : fileStore(DATA); };

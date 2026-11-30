import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { checkSchema, migrate, readMigrations } from '../server/src/migrations.mjs';
import { createApp } from '../server/src/app.mjs';
import { readConfig } from '../server/src/config.mjs';

const adapter = pg => ({ query: async (sql, args = []) => (await pg.query(sql, args)).rows,
  exec: sql => pg.exec(sql), transaction: fn => pg.transaction(tx => fn(adapter(tx))) });
const script = new URL('../server/scripts/prepare-agent-studio.mjs', import.meta.url).pathname.replaceAll('%20', ' ');
const generate = (...args) => execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' });

test('agent studio publication: the new API is ready on today\'s production schema; install and rollback are guarded', async () => {
  const pg = new PGlite(), db = adapter(pg);
  try {
    const all = await readMigrations();
    // Production today: ten migrations. The new API must stay ready before 0011 and 0012.
    await migrate(db, all.slice(0, 10));
    for (const name of ['runtime-role', 'clinic-runtime-role', 'agent-settings-role']) {
      await db.exec((await readFile(new URL(`../server/sql/${name}.sql`, import.meta.url), 'utf8')).replace('ON DATABASE nina TO', 'ON DATABASE postgres TO'));
    }
    const config = readConfig({ NODE_ENV: 'production', API_ORIGIN: 'https://api.nina.example.com', FRONTEND_ORIGIN: 'https://nina.example.com', DATABASE_URL: 'postgresql://nina_app:x@localhost/nina' });
    const ready = async () => { await db.exec('SET ROLE nina_app'); try { return (await createApp({ db, config, migrations: all })(new Request(config.apiOrigin + '/readyz'))).status; } finally { await db.exec('RESET ROLE'); } };
    assert.equal(await ready(), 200);
    const [{ name, owner }] = await db.query("SELECT current_database() name,current_user owner");
    assert.match(generate(), /current_database\(\)<>'nina' OR current_user<>'nina_owner'/);
    const run = async (...args) => {
      try { await db.exec(generate(...args).replace('\\set ON_ERROR_STOP on\n', '').replace("current_database()<>'nina'", `current_database()<>'${name}'`).replace("current_user<>'nina_owner'", `current_user<>'${owner}'`)); return 'ok'; }
      catch (error) { await db.exec('ROLLBACK'); return error.message; }
    };
    const installed = async () => (await db.query("SELECT to_regclass('nina_agent.config_draft') IS NOT NULL AND to_regclass('nina_agent.config_versions') IS NOT NULL AS yes"))[0].yes;
    const count = async () => (await db.query('SELECT count(*)::int n FROM nina_meta.schema_migrations'))[0].n;
    // 0012 only after the media migration (0011).
    assert.equal(await run('--commit'), 'AGENT_STUDIO_SCHEMA_CHANGED');
    await migrate(db, all.slice(0, 11));
    assert.equal(await ready(), 200);
    assert.equal(await run('--rollback', '--commit'), 'AGENT_STUDIO_SCHEMA_CHANGED');
    await db.query(`INSERT INTO nina_agent.settings(payload,source_snapshot_sha256,source_payload_sha256,payload_sha256)
      SELECT p,$1,$1,encode(sha256(convert_to(p::text,'UTF8')),'hex') FROM(SELECT '{}'::jsonb p) input`, ['b'.repeat(64)]);
    // Rehearsal leaves no trace.
    assert.equal(await run(), 'ok');
    assert.deepEqual([await installed(), await count()], [false, 11]);
    assert.equal(await run('--commit'), 'ok');
    assert.deepEqual([await installed(), await count(), await checkSchema(db, all.slice(0, 12))], [true, 12, true]);
    assert.equal(await ready(), 200);
    const may = async (object, privilege, column) => (column ? await db.query('SELECT has_column_privilege($1::name,$2::text,$3::text,$4::text) AS yes', ['nina_app', object, column, privilege])
      : await db.query('SELECT has_table_privilege($1::name,$2::text,$3::text) AS yes', ['nina_app', object, privilege]))[0].yes;
    assert.deepEqual([await may('nina_agent.config_versions', 'SELECT'), await may('nina_agent.config_versions', 'INSERT'), await may('nina_agent.config_versions', 'UPDATE'),
      await may('nina_agent.config_versions', 'DELETE'), await may('nina_agent.config_draft', 'DELETE'), await may('nina_agent.config_draft', 'UPDATE', 'payload'),
      await may('nina_agent.config_draft', 'UPDATE', 'singleton')], [true, true, false, false, false, true, false]);
    assert.equal((await db.query("SELECT has_function_privilege('nina_app','nina_agent.is_admin()','EXECUTE') AS yes"))[0].yes, true);
    assert.equal((await db.query("SELECT has_schema_privilege('nina_app','nina_agent','CREATE') AS yes"))[0].yes, false);
    assert.equal(await run('--commit'), 'AGENT_STUDIO_SCHEMA_CHANGED');
    // Rollback: rehearsal first, then removal; the imported settings stay.
    assert.equal(await run('--rollback'), 'ok');
    assert.equal(await installed(), true);
    assert.equal(await run('--rollback', '--commit'), 'ok');
    assert.deepEqual([await installed(), await count(), await checkSchema(db, all.slice(0, 11))], [false, 11, true]);
    assert.equal((await db.query('SELECT count(*)::int n FROM nina_agent.settings'))[0].n, 1);
    assert.equal(await run('--commit'), 'ok');
    assert.equal(await installed(), true);
    for (const bad of [['--other'], ['--rollback', '--rollback'], ['--commit', '--commit']]) assert.throws(() => execFileSync(process.execPath, [script, ...bad], { stdio: 'pipe' }), bad.join(' '));
  } finally { await pg.close(); }
});

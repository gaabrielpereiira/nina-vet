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
const script = new URL('../server/scripts/prepare-attendance.mjs', import.meta.url).pathname.replaceAll('%20', ' ');
const generate = (...args) => execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' });

test('attendance publication: the new API is ready on today\'s production schema; install and rollback are guarded', async () => {
  const pg = new PGlite(), db = adapter(pg);
  try {
    const all = await readMigrations();
    // Produção hoje: doze migrações. A API nova continua pronta antes da 0013.
    await migrate(db, all.slice(0, 12));
    for (const name of ['runtime-role', 'clinic-runtime-role', 'agent-settings-role', 'agent-studio-role']) {
      await db.exec((await readFile(new URL(`../server/sql/${name}.sql`, import.meta.url), 'utf8')).replace('ON DATABASE nina TO', 'ON DATABASE postgres TO'));
    }
    const config = readConfig({ NODE_ENV: 'production', API_ORIGIN: 'https://api.nina.example.com', FRONTEND_ORIGIN: 'https://nina.example.com', DATABASE_URL: 'postgresql://nina_app:x@localhost/nina' });
    const ready = async () => { await db.exec('SET ROLE nina_app'); try { return (await createApp({ db, config, migrations: all })(new Request(config.apiOrigin + '/readyz'))).status; } finally { await db.exec('RESET ROLE'); } };
    assert.equal(await ready(), 200);
    const [{ name, owner }] = await db.query('SELECT current_database() name,current_user owner');
    assert.match(generate(), /current_database\(\)<>'nina' OR current_user<>'nina_owner'/);
    const run = async (...args) => {
      try { await db.exec(generate(...args).replace('\\set ON_ERROR_STOP on\n', '').replace("current_database()<>'nina'", `current_database()<>'${name}'`).replace("current_user<>'nina_owner'", `current_user<>'${owner}'`)); return 'ok'; }
      catch (error) { await db.exec('ROLLBACK'); return error.message; }
    };
    const installed = async () => (await db.query("SELECT to_regclass('nina_agent.automation') IS NOT NULL AND to_regprocedure('nina_channels.staff_chat_attend(text,text,uuid,text)') IS NOT NULL AS yes"))[0].yes;
    const count = async () => (await db.query('SELECT count(*)::int n FROM nina_meta.schema_migrations'))[0].n;
    assert.equal(await run('--rollback', '--commit'), 'ATTENDANCE_SCHEMA_CHANGED');
    // Ensaio não deixa rastro.
    assert.equal(await run(), 'ok');
    assert.deepEqual([await installed(), await count()], [false, 12]);
    assert.equal(await run('--commit'), 'ok');
    assert.deepEqual([await installed(), await count(), await checkSchema(db, all.slice(0, 13))], [true, 13, true]);
    assert.equal(await ready(), 200);
    // A chave começa desligada e a equipe não ganha nenhuma permissão de envio.
    assert.deepEqual(await db.query('SELECT enabled FROM nina_agent.automation'), [{ enabled: false }]);
    const can = async (fn) => (await db.query("SELECT has_function_privilege('nina_app',$1::text,'EXECUTE') AS yes", [fn]))[0].yes;
    assert.deepEqual([await can('nina_channels.staff_chat_attend(text,text,uuid,text)'), await can('nina_channels.staff_chat_archive(text,text,uuid,boolean)'),
      await can('nina_channels.staff_nina_on()'), await can('nina_channels.chat_mode(nina_clinic.conversation_status,boolean,uuid,nina_clinic.team_assignment)')], [true, true, true, false]);
    const may = async (column, privilege) => (await db.query("SELECT has_column_privilege('nina_app','nina_agent.automation',$1::text,$2::text) AS yes", [column, privilege]))[0].yes;
    assert.deepEqual([await may('enabled', 'UPDATE'), await may('singleton', 'UPDATE'), (await db.query("SELECT has_table_privilege('nina_app','nina_agent.automation','DELETE') AS yes"))[0].yes], [true, false, false]);
    assert.equal(await run('--commit'), 'ATTENDANCE_SCHEMA_CHANGED');
    // Volta: ensaio, depois remoção.
    assert.equal(await run('--rollback'), 'ok');
    assert.equal(await installed(), true);
    assert.equal(await run('--rollback', '--commit'), 'ok');
    assert.deepEqual([await installed(), await count(), await checkSchema(db, all.slice(0, 12))], [false, 12, true]);
    assert.equal((await db.query("SELECT count(*)::int n FROM pg_trigger WHERE tgname='reopen_archived'"))[0].n, 0);
    assert.equal(await ready(), 200);
    assert.equal(await run('--commit'), 'ok');
    assert.equal(await installed(), true);
    for (const bad of [['--other'], ['--rollback', '--rollback'], ['--commit', '--commit']]) assert.throws(() => execFileSync(process.execPath, [script, ...bad], { stdio: 'pipe' }), bad.join(' '));
  } finally { await pg.close(); }
});

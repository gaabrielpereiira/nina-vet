// Gera o SQL das etapas do chat. Sem --commit, termina em ROLLBACK (ensaio).
//   prepare-chat.mjs                 0010: leitura e posição de leitura
//   prepare-chat.mjs --write         libera o envio de texto (assumir, devolver, responder)
//   prepare-chat.mjs --media         0011: instala o envio de mídia, ainda fechado
//   prepare-chat.mjs --media-write   libera o envio de mídia
//   prepare-chat.mjs --revoke        fecha todo o envio (texto e mídia), sem apagar nada
//   prepare-chat.mjs --media-rollback / --rollback   remove a 0011 / a 0010, nesta ordem;
//                                    só antes de voltar a uma API anterior
import { readFile } from 'node:fs/promises';
import { readMigrations } from '../src/migrations.mjs';

const migrations = (await readMigrations()).slice(0,11);
const [chat,media] = migrations.slice(9);
if (migrations.length !== 11 || chat.version !== '0010_chat.sql' || media.version !== '0011_chat_media.sql') throw new Error('Unexpected migration history');
const args = process.argv.slice(2);
const modes = args.filter(arg => arg !== '--commit');
const apply = args.includes('--commit');
const role = name => readFile(new URL(`../sql/${name}.sql`,import.meta.url),'utf8');
const register = m => `INSERT INTO nina_meta.schema_migrations(version,checksum) VALUES('${m.version}','${m.checksum}');`;
const forget = m => `DELETE FROM nina_meta.schema_migrations WHERE version='${m.version}' AND checksum='${m.checksum}';`;
const signature = { finish:'nina_channels.staff_chat_finish(text,text,uuid,uuid,text,text,text)', media:'nina_channels.staff_chat_finish_media(text,text,uuid,uuid,text,text,text,jsonb,jsonb)' };
const text = ['staff_inbox_assign(text,text,uuid,boolean)','staff_inbox_reserve(text,text,uuid,uuid,text)','staff_inbox_finish(text,uuid,uuid,text,text)'].map(name => 'nina_channels.' + name);
// Histórico exigido (quantidade de migrações aplicadas) e o que cada modo executa.
const steps = {
  '--install': [[9], async () => `${chat.sql}\n${await role('chat-role')}\n${register(chat)}`],
  '--write': [[10,11], async () => `${await role('staff-inbox-write-role')}\n${await role('chat-write-role')}`],
  '--media': [[10], async () => `${media.sql}\n${await role('chat-media-role')}\n${register(media)}`],
  '--media-write': [[11], async () => `DO $open$ BEGIN IF NOT has_function_privilege('nina_app','${signature.finish}','EXECUTE')
  THEN RAISE EXCEPTION 'CHAT_TEXT_FIRST'; END IF; END $open$;\n${await role('chat-media-write-role')}`],
  '--revoke': [[10,11], async () => `REVOKE EXECUTE ON FUNCTION ${[...text,signature.finish].join(',')} FROM nina_app;
DO $close$ BEGIN IF to_regprocedure('${signature.media}') IS NOT NULL THEN REVOKE EXECUTE ON FUNCTION ${signature.media} FROM nina_app; END IF; END $close$;`],
  '--media-rollback': [[11], async () => `DROP FUNCTION ${signature.media};\n${forget(media)}`],
  '--rollback': [[10], async () => `DROP FUNCTION ${signature.finish},nina_channels.staff_chat_read(text,text,uuid,uuid),
  nina_channels.staff_chat_thread(text,text,uuid,timestamptz,uuid,boolean),nina_channels.staff_chat_unread(text,text),
  nina_channels.staff_chat_list(text,text,text,text,integer),nina_channels.inbox_unread(uuid);
DROP TABLE nina_channels.inbox_reads;\n${forget(chat)}`],
};
const mode = modes[0] ?? '--install';
if (modes.length > 1 || modes[0] === '--install' || !Object.hasOwn(steps,mode)) throw new Error('Unknown option');
const [counts,build] = steps[mode];
const known = migrations.slice(0,Math.max(...counts)).map((m,i)=>`(${i+1},'${m.version}','${m.checksum}')`).join(',\n');
process.stdout.write(`\\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
SELECT pg_advisory_xact_lock(7251030001);
LOCK TABLE nina_meta.schema_migrations IN SHARE ROW EXCLUSIVE MODE;
DO $guard$
DECLARE applied integer;
BEGIN
  IF current_database()<>'nina' OR current_user<>'nina_owner' THEN RAISE EXCEPTION 'CHAT_WRONG_TARGET'; END IF;
  SELECT count(*) INTO applied FROM nina_meta.schema_migrations;
  IF applied NOT IN (${counts.join(',')}) OR EXISTS (
    SELECT 1 FROM (VALUES ${known}) expected(position,version,checksum)
    LEFT JOIN nina_meta.schema_migrations actual USING(version)
    WHERE expected.position<=applied AND actual.checksum IS DISTINCT FROM expected.checksum
  ) THEN RAISE EXCEPTION 'CHAT_SCHEMA_CHANGED'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='nina_channel_processor'
    AND NOT rolcanlogin AND NOT rolsuper AND NOT rolcreaterole AND NOT rolbypassrls)
    OR pg_has_role('nina_app','nina_channel_processor','MEMBER')
    OR NOT has_table_privilege('nina_channel_processor','nina_channels.inbox_replies','SELECT')
    THEN RAISE EXCEPTION 'CHAT_UNSAFE_ROLE'; END IF;
END $guard$;
${await build()}
${apply?'COMMIT':'ROLLBACK'};
`);

// Gera o SQL do atendimento (migração 0013). Sem --commit, termina em ROLLBACK (ensaio).
//   prepare-attendance.mjs             instala a 0013 e as permissões de attendance-role.sql
//   prepare-attendance.mjs --rollback  remove a 0013 (chave da Nina, funções e gatilho); só
//                                      antes de voltar a uma API que não conhece a 0013.
//                                      Quem atende e o arquivo de cada conversa ficam como estão.
// Exige a 0012 (área Agente & IA) já aplicada: as migrações seguem em ordem.
import { readFile } from 'node:fs/promises';
import { readMigrations } from '../src/migrations.mjs';

const migrations = (await readMigrations()).slice(0, 13);
const attendance = migrations[12];
if (migrations.length !== 13 || attendance.version !== '0013_attendance.sql' || migrations[11].version !== '0012_agent_studio.sql') throw new Error('Unexpected migration history');
const args = process.argv.slice(2);
const modes = args.filter(arg => arg !== '--commit');
const apply = args.includes('--commit');
if (modes.length > 1 || (modes[0] && modes[0] !== '--rollback') || args.filter(arg => arg === '--commit').length > 1) throw new Error('Unknown option');
const rollback = modes[0] === '--rollback';
const role = await readFile(new URL('../sql/attendance-role.sql', import.meta.url), 'utf8');
const expected = rollback ? 13 : 12;
const known = migrations.slice(0, expected).map((m, i) => `(${i + 1},'${m.version}','${m.checksum}')`).join(',\n');
const body = rollback ? `DROP TRIGGER reopen_archived ON nina_clinic.messages;
DROP FUNCTION nina_clinic.reopen_archived();
DROP FUNCTION nina_channels.staff_chat_archive(text,text,uuid,boolean);
DROP FUNCTION nina_channels.staff_chat_attend(text,text,uuid,text);
DROP FUNCTION nina_channels.staff_chat_thread2(text,text,uuid,timestamptz,uuid,boolean);
DROP FUNCTION nina_channels.staff_chat_list2(text,text,text,text,integer);
DROP FUNCTION nina_channels.staff_nina_on();
DROP FUNCTION nina_channels.chat_mode(nina_clinic.conversation_status,boolean,uuid,nina_clinic.team_assignment);
DROP INDEX nina_clinic.conversations_archived_order_idx;
DROP TABLE nina_agent.automation;
DELETE FROM nina_meta.schema_migrations WHERE version='${attendance.version}' AND checksum='${attendance.checksum}';`
  : `${attendance.sql}\n${role}\nINSERT INTO nina_meta.schema_migrations(version,checksum) VALUES('${attendance.version}','${attendance.checksum}');`;
process.stdout.write(`\\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
SELECT pg_advisory_xact_lock(7251030013);
LOCK TABLE nina_meta.schema_migrations IN SHARE ROW EXCLUSIVE MODE;
DO $guard$
DECLARE applied integer;
BEGIN
  IF current_database()<>'nina' OR current_user<>'nina_owner' THEN RAISE EXCEPTION 'ATTENDANCE_WRONG_TARGET'; END IF;
  SELECT count(*) INTO applied FROM nina_meta.schema_migrations;
  IF applied<>${expected} OR EXISTS (
    SELECT 1 FROM (VALUES ${known}) expected(position,version,checksum)
    LEFT JOIN nina_meta.schema_migrations actual USING(version)
    WHERE actual.checksum IS DISTINCT FROM expected.checksum
  ) THEN RAISE EXCEPTION 'ATTENDANCE_SCHEMA_CHANGED'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='nina_app'
    AND NOT rolsuper AND NOT rolcreaterole AND NOT rolbypassrls) THEN RAISE EXCEPTION 'ATTENDANCE_UNSAFE_ROLE'; END IF;
END $guard$;
${body}
${apply ? 'COMMIT' : 'ROLLBACK'};
`);

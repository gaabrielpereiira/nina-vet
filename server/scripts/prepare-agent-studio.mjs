// Gera o SQL da área Agente & IA (migração 0012). Sem --commit, termina em ROLLBACK (ensaio).
//   prepare-agent-studio.mjs             instala a 0012 e as permissões de agent-studio-role.sql
//   prepare-agent-studio.mjs --rollback  remove a 0012 (rascunho e versões); só antes de
//                                        voltar a uma API que não conhece a 0012
// Exige a 0011 (mídia do chat) já aplicada: as migrações seguem em ordem.
import { readFile } from 'node:fs/promises';
import { readMigrations } from '../src/migrations.mjs';

const migrations = (await readMigrations()).slice(0, 12);
const studio = migrations[11];
if (migrations.length !== 12 || studio.version !== '0012_agent_studio.sql' || migrations[10].version !== '0011_chat_media.sql') throw new Error('Unexpected migration history');
const args = process.argv.slice(2);
const modes = args.filter(arg => arg !== '--commit');
const apply = args.includes('--commit');
if (modes.length > 1 || (modes[0] && modes[0] !== '--rollback') || args.filter(arg => arg === '--commit').length > 1) throw new Error('Unknown option');
const rollback = modes[0] === '--rollback';
const role = await readFile(new URL('../sql/agent-studio-role.sql', import.meta.url), 'utf8');
const expected = rollback ? 12 : 11;
const known = migrations.slice(0, expected).map((m, i) => `(${i + 1},'${m.version}','${m.checksum}')`).join(',\n');
const body = rollback ? `DROP TABLE nina_agent.config_draft;
DROP TABLE nina_agent.config_versions;
DROP FUNCTION nina_agent.is_admin();
DELETE FROM nina_meta.schema_migrations WHERE version='${studio.version}' AND checksum='${studio.checksum}';`
  : `${studio.sql}\n${role}\nINSERT INTO nina_meta.schema_migrations(version,checksum) VALUES('${studio.version}','${studio.checksum}');`;
process.stdout.write(`\\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
SELECT pg_advisory_xact_lock(7251030012);
LOCK TABLE nina_meta.schema_migrations IN SHARE ROW EXCLUSIVE MODE;
DO $guard$
DECLARE applied integer;
BEGIN
  IF current_database()<>'nina' OR current_user<>'nina_owner' THEN RAISE EXCEPTION 'AGENT_STUDIO_WRONG_TARGET'; END IF;
  SELECT count(*) INTO applied FROM nina_meta.schema_migrations;
  IF applied<>${expected} OR EXISTS (
    SELECT 1 FROM (VALUES ${known}) expected(position,version,checksum)
    LEFT JOIN nina_meta.schema_migrations actual USING(version)
    WHERE actual.checksum IS DISTINCT FROM expected.checksum
  ) THEN RAISE EXCEPTION 'AGENT_STUDIO_SCHEMA_CHANGED'; END IF;
  IF to_regclass('nina_agent.settings') IS NULL OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='nina_app'
    AND NOT rolsuper AND NOT rolcreaterole AND NOT rolbypassrls) THEN RAISE EXCEPTION 'AGENT_STUDIO_UNSAFE_ROLE'; END IF;
END $guard$;
${body}
${apply ? 'COMMIT' : 'ROLLBACK'};
`);

-- Área Agente & IA: um rascunho editável e as versões publicadas da configuração
-- da Nina. Só guarda configuração: nada aqui liga respostas automáticas, envia
-- mensagens ou mexe na agenda. A validação completa do conteúdo fica na API.
SET LOCAL lock_timeout='5s';
CREATE TABLE nina_agent.config_versions (
  version integer PRIMARY KEY CHECK (version > 0),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload)='object' AND octet_length(payload::text) <= 524288),
  payload_sha256 text NOT NULL CHECK (payload_sha256=encode(sha256(convert_to(payload::text,'UTF8')),'hex')),
  note text NOT NULL CHECK (length(btrim(note)) BETWEEN 1 AND 300),
  published_by uuid REFERENCES nina_auth.users(id) ON DELETE SET NULL,
  published_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE nina_agent.config_draft (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload)='object' AND octet_length(payload::text) <= 524288),
  revision integer NOT NULL CHECK (revision > 0),
  based_on integer REFERENCES nina_agent.config_versions(version),
  updated_by uuid REFERENCES nina_auth.users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON nina_agent.config_versions, nina_agent.config_draft FROM PUBLIC;
ALTER TABLE nina_agent.config_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE nina_agent.config_draft ENABLE ROW LEVEL SECURITY;
-- Mesma regra da 0007: só uma conta de administração ativa, identificada na transação.
CREATE FUNCTION nina_agent.is_admin() RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS(SELECT 1 FROM nina_auth.users u JOIN nina_auth.user_roles r ON r.user_id=u.id
    WHERE u.id=nullif(current_setting('nina.user_id',true),'')::uuid AND u.disabled_at IS NULL AND r.role='admin');
$$;
REVOKE ALL ON FUNCTION nina_agent.is_admin() FROM PUBLIC;
CREATE POLICY admin_read ON nina_agent.config_versions FOR SELECT USING (nina_agent.is_admin());
CREATE POLICY admin_publish ON nina_agent.config_versions FOR INSERT WITH CHECK (nina_agent.is_admin()
  AND published_by=nullif(current_setting('nina.user_id',true),'')::uuid);
CREATE POLICY admin_read ON nina_agent.config_draft FOR SELECT USING (nina_agent.is_admin());
CREATE POLICY admin_create ON nina_agent.config_draft FOR INSERT WITH CHECK (nina_agent.is_admin());
CREATE POLICY admin_edit ON nina_agent.config_draft FOR UPDATE USING (nina_agent.is_admin())
  WITH CHECK (nina_agent.is_admin() AND updated_by=nullif(current_setting('nina.user_id',true),'')::uuid);

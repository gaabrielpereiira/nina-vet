-- Área Agente & IA. Aplicar depois da 0012. Administradores leem e editam o
-- rascunho e publicam versões novas; versões publicadas nunca são alteradas nem
-- apagadas pela API. Nenhuma permissão de envio, agenda ou execução.
GRANT USAGE ON SCHEMA nina_agent TO nina_app;
GRANT EXECUTE ON FUNCTION nina_agent.is_admin() TO nina_app;
GRANT SELECT, INSERT ON nina_agent.config_versions TO nina_app;
GRANT SELECT, INSERT, UPDATE (payload, revision, based_on, updated_by, updated_at) ON nina_agent.config_draft TO nina_app;

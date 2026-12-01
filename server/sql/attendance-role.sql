-- Atendimento (0013). Aplicar depois da 0013 e das permissões do chat (chat-role.sql)
-- e da área do agente (agent-studio-role.sql). A equipe vê quem atende cada conversa,
-- assume, devolve para a fila ou para a Nina e arquiva; administradores ligam e
-- desligam a Nina nova. Nenhuma permissão de envio: isso continua no chat-write-role.
GRANT USAGE ON SCHEMA nina_agent TO nina_app;
GRANT EXECUTE ON FUNCTION nina_agent.is_admin() TO nina_app;
GRANT SELECT, UPDATE (enabled, updated_by, updated_at) ON nina_agent.automation TO nina_app;
GRANT EXECUTE ON FUNCTION nina_channels.staff_nina_on(),
  nina_channels.staff_chat_list2(text,text,text,text,integer),
  nina_channels.staff_chat_thread2(text,text,uuid,timestamptz,uuid,boolean),
  nina_channels.staff_chat_attend(text,text,uuid,text),
  nina_channels.staff_chat_archive(text,text,uuid,boolean) TO nina_app;

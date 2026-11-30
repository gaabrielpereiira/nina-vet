-- Apply only after the team may already reply with text (chat-write-role.sql).
GRANT EXECUTE ON FUNCTION nina_channels.staff_chat_finish_media(text,text,uuid,uuid,text,text,text,jsonb,jsonb) TO nina_app;

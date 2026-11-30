-- Install only. Run after chat-role.sql; sending media is a separate grant.
GRANT CREATE ON SCHEMA nina_channels TO nina_channel_processor;
ALTER FUNCTION nina_channels.staff_chat_finish_media(text,text,uuid,uuid,text,text,text,jsonb,jsonb) OWNER TO nina_channel_processor;
REVOKE CREATE ON SCHEMA nina_channels FROM nina_channel_processor;

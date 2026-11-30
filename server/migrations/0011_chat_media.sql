-- Envio de mídia pelo chat. Aditiva: as funções da 0010 continuam.
-- The stored file uses the same deterministic ID the signed echo will look for,
-- so the echo finds identical bytes and is treated as a duplicate.
CREATE FUNCTION nina_channels.staff_chat_finish_media(p_account text,p_profile text,p_id uuid,p_operation uuid,p_status text,
  p_provider_id text,p_caption text,p_sent jsonb,p_file jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE reply nina_channels.inbox_replies%ROWTYPE; receipt nina_channels.delivery_receipts%ROWTYPE;
        stored nina_channels.media_files%ROWTYPE; native uuid; kind text:=p_sent->>'kind';
BEGIN
  IF NOT nina_clinic.can_write(false) OR p_status NOT IN ('accepted','rejected','uncertain')
    OR kind IS NULL OR kind NOT IN ('image','video','audio','document')
    OR NOT EXISTS (SELECT 1 FROM nina_channels.processor_scope s WHERE s.account_id=p_account AND s.profile_id=p_profile) THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('nina-channel:'||p_account,0));
  UPDATE nina_channels.inbox_replies SET status=p_status,provider_message_id=p_provider_id
  WHERE operation_id=p_operation AND conversation_id=p_id AND account_id=p_account AND status='sending'
    AND actor_id=nullif(current_setting('nina.user_id',true),'')::uuid RETURNING * INTO reply;
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_status<>'accepted' OR encode(sha256(convert_to(concat_ws(E'\n','media',kind,p_sent->>'mime',p_sent->>'name',p_sent->>'sha256',
    CASE WHEN (p_sent->>'voice')::boolean THEN 'voice' ELSE 'file' END,coalesce(p_caption,'')),'UTF8')),'hex')<>reply.fingerprint THEN RETURN true; END IF;
  SELECT l.message_id INTO native FROM nina_channels.message_links l WHERE l.account_id=p_account AND l.external_id=p_provider_id;
  IF native IS NOT NULL THEN RETURN true; END IF;
  SELECT m.id INTO native FROM nina_clinic.messages m WHERE m.conversation_id=p_id AND m.whatsapp_message_id=p_provider_id
    ORDER BY m.created_at,m.id LIMIT 1;
  IF native IS NULL THEN
    INSERT INTO nina_clinic.messages(conversation_id,whatsapp_message_id,type,from_type,content,status,sent_at,metadata)
    VALUES(p_id,p_provider_id,kind::nina_clinic.message_type,'human',nullif(p_caption,''),'sent',clock_timestamp(),
      jsonb_build_object('source','nina_inbox','sent_via','api','standby',false)) RETURNING id INTO native;
  END IF;
  INSERT INTO nina_channels.message_links VALUES(p_account,p_provider_id,native) ON CONFLICT DO NOTHING;
  -- Without a stored file the echo still delivers it later; a different file is never linked.
  IF jsonb_typeof(p_file)='object' THEN
    INSERT INTO nina_channels.media_files(id,account_id,byte_count,sha256,mime,display_name)
      VALUES((p_file->>'id')::uuid,p_account,(p_file->>'bytes')::bigint,p_file->>'sha256',p_file->>'mime',p_file->>'filename') ON CONFLICT DO NOTHING;
    SELECT * INTO stored FROM nina_channels.media_files f WHERE f.id=(p_file->>'id')::uuid;
    IF stored.account_id=p_account AND stored.byte_count=(p_file->>'bytes')::bigint AND stored.sha256=p_file->>'sha256' AND stored.mime=p_file->>'mime' THEN
      INSERT INTO nina_channels.message_files VALUES(native,0,stored.id,kind,CASE kind WHEN 'document' THEN 'file' ELSE kind END,
        false,coalesce((p_sent->>'voice')::boolean,false)) ON CONFLICT DO NOTHING;
      UPDATE nina_clinic.messages SET media_url='/v1/files/'||stored.id,media_type=stored.mime WHERE id=native;
    END IF;
  END IF;
  SELECT * INTO receipt FROM nina_channels.delivery_receipts d WHERE d.account_id=p_account AND d.external_id=p_provider_id;
  IF FOUND THEN
    UPDATE nina_clinic.messages SET delivered_at=receipt.delivered_at,read_at=receipt.read_at,
      status=CASE WHEN receipt.read_at IS NOT NULL THEN 'read' WHEN receipt.delivered_at IS NOT NULL THEN 'delivered'
        WHEN receipt.failed_at IS NOT NULL THEN 'failed' ELSE 'sent' END::nina_clinic.message_status WHERE id=native;
  END IF;
  UPDATE nina_clinic.conversations SET last_message_at=greatest(last_message_at,clock_timestamp()),updated_at=clock_timestamp() WHERE id=p_id;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION nina_channels.staff_chat_finish_media(text,text,uuid,uuid,text,text,text,jsonb,jsonb) FROM PUBLIC;

const MAX_RESPONSE_BYTES = 16384;
// Definite refusals documented by the provider: nothing was sent. Everything else,
// including 409, 5xx and timeouts, is ambiguous and never retried automatically.
const refused = [400,401,402,403,404,413,415,422,429];

async function send(fetcher, scope, target, operationId, log, { body, headers = {}, timeout }) {
  let status;
  try {
    const response = await fetcher(`https://zernio.com/api/v1/inbox/conversations/${target}/messages`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
      headers: { authorization: `Bearer ${scope.apiKey}`, 'idempotency-key': operationId, ...headers }, body,
    });
    status = response.status;
    const reader = response.body?.getReader();
    if (!response.ok || !reader) {
      await reader?.cancel();
      return refused.includes(status) ? { status: 'rejected' } : { status: 'uncertain' };
    }
    const parts = [];
    let length = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > MAX_RESPONSE_BYTES) { await reader.cancel(); return { status: 'uncertain' }; }
        parts.push(Buffer.from(value));
      }
    } finally { reader.releaseLock(); }
    const result = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (result.success === true && result.data?.conversationId === target &&
      typeof result.data?.messageId === 'string' && /^wamid\.[\w+/=-]{1,500}$/.test(result.data.messageId)) return { status: 'accepted', providerId: result.data.messageId };
  } catch {
    log({ event: 'whatsapp_send_uncertain', http_status: status ?? null });
  }
  return { status: 'uncertain' };
}
export const sendZernioText = (fetcher, scope, target, message, operationId, log) => send(fetcher, scope, target, operationId, log, {
  body: JSON.stringify({ accountId: scope.accountId, message }), headers: { 'content-type': 'application/json' }, timeout: 8000 });

export function sendZernioMedia(fetcher, scope, target, { bytes, file, caption }, operationId, log) {
  const body = new FormData();
  body.set('accountId', scope.accountId);
  if (caption) body.set('message', caption);
  if (file.voice) body.set('voiceNote', 'true');
  body.set('attachment', new File([bytes], file.name, { type: file.mime }));
  // The runtime sets the multipart boundary; a fixed content-type would break it.
  return send(fetcher, scope, target, operationId, log, { body, timeout: 45000 });
}

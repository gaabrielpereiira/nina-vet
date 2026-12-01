// WhatsApp de mentira para o ambiente LOCAL. Nenhuma chamada sai da máquina:
// os eventos entram pela rota assinada da própria API, como o provedor faria.
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { deflateSync } from 'node:zlib';
import { createMediaArchive } from '../../src/channel-media.mjs';

export const tutors = [
  { key: 'mariana', name: 'Mariana Duarte', phone: '5551900000001' },
  { key: 'rafael', name: 'Rafael Nunes', phone: '5551900000002' },
  { key: 'beatriz', name: 'Beatriz Alves', phone: '5551900000003' },
  { key: 'carlos', name: 'Carlos Prado', phone: '5551900000004' },
  { key: 'juliana', name: 'Juliana Reis', phone: '5551900000005' },
  { key: 'pedro', name: 'Pedro Lima', phone: '5551900000006' },
  { key: 'sofia', name: 'Sofia Teixeira', phone: '5551900000007' },
  { key: 'semnome', name: null, phone: '5551900000008' },
];
export const conversationId = phone => createHash('sha256').update('conversa:' + phone).digest('hex').slice(0, 24);
const byConversation = new Map(tutors.map(tutor => [conversationId(tutor.phone), tutor]));

export function assertLocal(config, env = process.env) {
  const host = new URL(config.database.url).hostname;
  if (config.production || env.NODE_ENV !== 'development' || !['localhost', '127.0.0.1', '[::1]'].includes(host) ||
      !env.ZERNIO_API_KEY?.startsWith('dev-local-')) throw new Error('O simulador só roda no ambiente local de desenvolvimento.');
}

export function incoming(config, tutor, { text = null, attachments = [], at = new Date() }) {
  const sentAt = at.toISOString();
  return { id: randomUUID(), event: 'message.received', timestamp: sentAt,
    account: { accountId: config.zernio.accountId, profileId: config.zernio.profileId, platform: 'whatsapp' },
    conversation: { id: conversationId(tutor.phone) },
    message: { platform: 'whatsapp', platformMessageId: 'wamid.' + randomUUID().replaceAll('-', ''), direction: 'incoming',
      conversationId: conversationId(tutor.phone), sentAt, text, attachments,
      sender: { id: tutor.phone, phoneNumber: '+' + tutor.phone, ...(tutor.name ? { name: tutor.name } : {}) } } };
}
export function outgoing(config, conversation, { text = null, attachments = [], at = new Date(), sentVia = 'human', providerId }) {
  const sentAt = at.toISOString();
  const tutor = byConversation.get(conversation);
  return { id: randomUUID(), event: 'message.sent', timestamp: sentAt,
    account: { accountId: config.zernio.accountId, profileId: config.zernio.profileId, platform: 'whatsapp' },
    conversation: { id: conversation, ...(tutor ? { participantId: tutor.phone } : {}) },
    message: { platform: 'whatsapp', platformMessageId: providerId ?? 'wamid.' + randomUUID().replaceAll('-', ''),
      direction: 'outgoing', conversationId: conversation, sentAt, text, attachments, sentVia } };
}
export function receipt(config, kind, providerId, at = new Date()) {
  return { id: randomUUID(), event: 'message.' + kind, timestamp: at.toISOString(), statusAt: at.toISOString(),
    account: { accountId: config.zernio.accountId, profileId: config.zernio.profileId, platform: 'whatsapp' },
    message: { platform: 'whatsapp', platformMessageId: providerId } };
}
export async function deliver(app, config, event) {
  const body = JSON.stringify(event);
  const response = await app(new Request(config.apiOrigin + '/v1/webhooks/zernio', { method: 'POST', body, headers: {
    'content-type': 'application/json', 'x-zernio-signature': createHmac('sha256', config.zernio.secret).update(body).digest('hex') } }));
  if (!response.ok) throw new Error('Evento simulado recusado: HTTP ' + response.status);
}

// Arquivos sintéticos, gerados em memória.
function png(width, height, pixel) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    Buffer.from(pixel(x / width, y / height)).copy(raw, y * (width * 3 + 1) + 1 + x * 3);
  }
  const table = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
  const crc = data => { let c = 0xffffffff; for (const byte of data) c = table[(c ^ byte) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const head = Buffer.from(type), size = Buffer.alloc(4), sum = Buffer.alloc(4);
    size.writeUInt32BE(data.length); sum.writeUInt32BE(crc(Buffer.concat([head, data]))); return Buffer.concat([size, head, data, sum]); };
  const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
function wav(seconds = 3) {
  const rate = 8000, samples = rate * seconds, out = Buffer.alloc(44 + samples * 2);
  out.write('RIFF', 0); out.writeUInt32LE(36 + samples * 2, 4); out.write('WAVEfmt ', 8); out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22); out.writeUInt32LE(rate, 24); out.writeUInt32LE(rate * 2, 28);
  out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34); out.write('data', 36); out.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) out.writeInt16LE(Math.round(Math.sin(i / rate * 2 * Math.PI * (220 + 60 * Math.sin(i / 900))) * 5000), 44 + i * 2);
  return out;
}
const pdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n4 0 obj<</Length 58>>stream\nBT /F1 16 Tf 40 110 Td (Exame ficticio - Vet+) Tj ET\nendstream endobj\n5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF');
const files = {
  '/foto.png': () => ['image/png', png(480, 360, (x, y) => [Math.round(150 + 70 * x), Math.round(180 - 60 * y), Math.round(120 + 60 * Math.sin(x * 6 + y * 4))])],
  '/audio.wav': () => ['audio/wav', wav()],
  '/exame.pdf': () => ['application/pdf', pdf],
};
export const mediaUrl = name => 'https://midia.example.test/' + name;
export function simulatedArchive(config, apiKey) {
  return createMediaArchive({ ...config.media, accountId: config.zernio.accountId, apiKey }, {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async ({ url }) => {
      const [mime, body] = files[url.pathname]?.() ?? [];
      return body ? { status: 200, headers: { 'content-type': mime, 'content-length': String(body.length) }, body: Readable.from([body]) }
        : { status: 404, headers: {}, body: Readable.from([]) };
    },
  });
}

const answers = ['Sim, pode ser!', 'Perfeito, muito obrigada pela atenção 🐾', 'Vou conferir e já te aviso.', 'Ele comeu bem hoje, só está um pouco quietinho.',
  'Consigo levar depois das 17h, tudo bem?'];
const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
// Textos especiais: #falha (recusado), #incerto (sem confirmação), #lento (demora).
// Uma pergunta (terminada em "?") recebe resposta do tutor fictício.
export function simulatedProvider(config, send, log = () => {}) {
  let turn = 0;
  return async (url, options) => {
    const target = new URL(url).pathname.split('/').at(-2);
    // Texto chega em JSON; mídia em multipart, como no provedor real.
    const form = options.body instanceof FormData ? options.body : null;
    const message = form ? form.get('message') ?? '' : JSON.parse(options.body).message;
    const upload = form?.get('attachment');
    const kind = !upload ? null : upload.type.startsWith('image/') ? 'image' : upload.type.startsWith('video/') ? 'video' : upload.type.startsWith('audio/') ? 'audio' : 'file';
    const attachments = kind ? [{ type: kind, url: mediaUrl('enviado/' + encodeURIComponent(upload.name)), filename: upload.name,
      ...(form.get('voiceNote') === 'true' ? { payload: { voice: true } } : {}) }] : [];
    if (message.includes('#falha')) return new Response('{}', { status: 400 });
    if (message.includes('#incerto')) throw new Error('simulated timeout');
    if (message.includes('#lento')) await wait(5000);
    const providerId = 'wamid.' + randomUUID().replaceAll('-', '');
    void (async () => {
      await wait(700); await send(outgoing(config, target, { text: message || null, attachments, sentVia: 'api', providerId }));
      await wait(900); await send(receipt(config, 'delivered', providerId));
      await wait(1800); await send(receipt(config, 'read', providerId));
      const tutor = byConversation.get(target);
      if (tutor && (kind || message.trim().endsWith('?'))) {
        await wait(2200); await send(incoming(config, tutor, { text: kind ? 'Recebi aqui, obrigada! 💚' : answers[turn++ % answers.length] }));
      }
    })().catch(error => log({ event: 'simulator_failed', code: error.message }));
    return Response.json({ success: true, data: { messageId: providerId, conversationId: target } });
  };
}

// IA SIMULADA para o ambiente local: responde no formato do Gemini, do GPT e do
// Claude sem sair da máquina. Serve para testar telas, nunca a qualidade das respostas.
export function simulatedGemini(log = () => {}) {
  const tomorrow = () => new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const hosts = { 'generativelanguage.googleapis.com': 'gemini', 'api.openai.com': 'openai', 'api.anthropic.com': 'anthropic' };
  return async (url, init) => {
    const provider = hosts[new URL(String(url)).host];
    if (!provider) throw new Error('Rede externa bloqueada no ambiente local.');
    const body = JSON.parse(init.body);
    const turns = provider === 'gemini' ? body.contents.map(item => ({ role: item.role, text: item.parts?.[0]?.text ?? '' }))
      : provider === 'openai' ? body.input.map(item => ({ role: item.role, text: item.content })) : body.messages.map(item => ({ role: item.role, text: item.content }));
    const last = [...turns].reverse().find(item => item.role === 'user')?.text ?? '';
    const lower = last.toLowerCase();
    const tools = provider === 'gemini' ? body.tools?.[0]?.functionDeclarations ?? [] : body.tools ?? [];
    const schemaOf = tool => tool.parameters ?? tool.input_schema ?? {};
    const name = { gemini: 'Gemini', openai: 'GPT', anthropic: 'Claude' }[provider];
    log({ event: 'ia_simulada', provider, tools: tools.length });
    let call;
    if (tools.length) {
      const props = schemaOf(tools[0]).properties ?? {};
      const skills = props.skills_used?.items?.enum ?? [];
      const used = skills.filter(id => id.split('-').some(word => word.length > 3 && lower.includes(word.slice(0, 5))));
      const has = tool => tools.some(item => item.name === tool);
      const with_ = (tool, args) => ({ name: tool, args: { ...args, ...(skills.length ? { skills_used: used } : {}) } });
      // Agendamento: como pedem as regras da clínica, até 2 horários livres em dias diferentes e a equipe confirma.
      const system = provider === 'gemini' ? body.systemInstruction?.parts?.[0]?.text ?? '' : provider === 'openai' ? body.instructions ?? '' : body.system ?? '';
      const offers = [...system.matchAll(/^- ([^,\n]+), (\d{2}\/\d{2}): (\d{2}:\d{2})–/gm)].slice(0, 2).map(match => `${match[1]} (${match[2]}) às ${match[3]}`);
      call = /urg|respira|sangr|humano|atendente|pessoa/.test(lower) ? with_('request_human_handoff', { reply: `(${name} simulado) Vou chamar alguém da equipe.`, reason: 'Pedido do tutor', urgent: /urg|respira|sangr/.test(lower) })
        : /marcar|agendar|consulta|horário|horario/.test(lower) && system.includes('## Agenda') && has('request_human_handoff') ? with_('request_human_handoff', {
          reply: offers.length ? `(${name} simulado) Tenho ${offers.join(' ou ')}. Qual fica melhor?\n\nUma pessoa da equipe vai confirmar o agendamento com você.`
            : `(${name} simulado) Qual dia e período ficam melhores para você? Uma pessoa da equipe vai confirmar o agendamento.`, reason: 'Agendamento: confirmar horário com o tutor', urgent: false })
        : /marcar|agendar|consulta/.test(lower) && has('propose_appointment') ? with_('propose_appointment', { reply: `(${name} simulado) Anotei. A equipe confirma o horário.`, pet_name: 'Animal do teste', date: tomorrow(), time: '10:00', service: '' })
        : /cancel/.test(lower) && has('propose_cancellation') ? with_('propose_cancellation', { reply: `(${name} simulado) Vou passar o cancelamento para a equipe.`, current: 'Consulta informada', reason: '' })
        : with_('reply_to_tutor', { reply: `(${name} simulado) Recebi: “${last.slice(0, 80)}”.${used.length ? '\n\nUsei as skills marcadas abaixo.' : ''}` });
    }
    const json = data => Response.json(data, { headers: { 'request-id': 'req_local' } });
    if (provider === 'openai') return json({ id: 'resp_local', model: body.model, status: 'completed', output: call
      ? [{ type: 'function_call', id: 'fc_local', call_id: 'call_local', name: call.name, arguments: JSON.stringify(call.args), status: 'completed' }]
      : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '(GPT simulado) Olá!' }] }] });
    if (provider === 'anthropic') return json({ id: 'msg_local', type: 'message', role: 'assistant', model: body.model, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
      content: call ? [{ type: 'tool_use', id: 'toolu_local', name: call.name, input: call.args }] : [{ type: 'text', text: '(Claude simulado) Olá!' }], stop_reason: call ? 'tool_use' : 'end_turn' });
    return json({ candidates: [{ finishReason: 'STOP', content: { parts: [call ? { functionCall: call } : { text: '(IA simulada) Olá! Resposta gerada localmente.' }] } }] });
  };
}

// VetSoft de mentira para o ambiente LOCAL: login e agenda fictícia a partir da data pedida.
// Só leitura: qualquer escrita é recusada. Nenhuma chamada sai da máquina.
export function simulatedVetsoft(log = () => {}) {
  const day = (date, offset) => new Date(Date.parse(date + 'T12:00:00Z') + offset * 86400000).toISOString().slice(0, 10);
  return async (url, init) => {
    const target = new URL(String(url));
    if (target.host !== 'api.vetsoft.com.br') throw new Error('Rede externa bloqueada no ambiente local.');
    log({ event: 'vetsoft_simulado', method: init.method, path: target.pathname });
    if (target.pathname === '/login' && init.method === 'POST') return Response.json({ access_token: 'dev-local-' + randomUUID(), token_type: 'bearer', expires_in: 3600 });
    if (init.method !== 'GET') return Response.json({ message: 'Somente leitura no ambiente local.' }, { status: 405 });
    if (target.pathname === '/service-types') return Response.json({ data: [{ cod_tipo_atendimento: 1, nom_tipo_atendimento: 'Consulta' }, { cod_tipo_atendimento: 2, nom_tipo_atendimento: 'Vacina' }] });
    if (target.pathname !== '/agenda') return Response.json({ message: 'Não encontrado.' }, { status: 404 });
    const from = target.searchParams.get('dat_inicio');
    const events = [];
    for (let offset = 0; offset < 7; offset++) {
      const date = day(from, offset);
      if (offset % 2 === 0) events.push({ cod_evento: offset * 10 + 1, dat_evento: `${date} 09:00:00`, dat_termino: `${date} 10:00:00`, nom_cliente: 'Tutor fictício', nom_animal: 'Pet fictício', sit_evento: 'Agendado' });
      if (offset % 3 === 0) events.push({ cod_evento: offset * 10 + 2, dat_evento: `${date} 14:00:00`, dat_termino: `${date} 15:30:00`, nom_cliente: 'Tutora fictícia', nom_animal: 'Gata fictícia', sit_evento: 'Confirmado' });
      if (offset === 1) events.push({ cod_evento: 99, dat_evento: `${date} 10:30:00`, dat_termino: `${date} 11:00:00`, sit_evento: 'Cancelado' });
    }
    return Response.json({ data: events, meta: { last_page: 1 } });
  };
}

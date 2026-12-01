// Gemini e GPT pela API HTTP de cada fornecedor, e a escolha entre os três.
// Todos recebem a mesma conversa e devolvem { calls: [{ name, args }], text }.
import { ApiError } from './errors.mjs';
import { boundedJson } from './ai-rehearsals.mjs';
import { aiCatalog } from './agent-config.mjs';
import { callClaude } from './ai-anthropic.mjs';

const TIMEOUT = 45000;
const failure = (label, status, model) => {
  if (status === 401 || status === 403) return new ApiError(503, 'AGENT_AI_AUTH', `A chave do ${label} foi recusada. Confira a chave no servidor.`);
  if (status === 404) return new ApiError(422, 'AGENT_AI_MODEL', `O ${label} não reconhece o modelo “${model}”.`);
  if (status === 429) return new ApiError(503, 'AI_PROVIDER_LIMIT', `O limite do ${label} foi atingido. Tente mais tarde.`);
  if (status === 400) return new ApiError(502, 'AGENT_AI_REQUEST', `O ${label} não aceitou o pedido. Tente outro modelo.`);
  return new ApiError(503, 'AI_UNAVAILABLE', `O ${label} não respondeu. Tente de novo.`);
};
const invalid = label => new ApiError(502, 'AI_INVALID_RESPONSE', `A resposta do ${label} veio incompleta. Tente de novo.`);

async function post(label, model, fetcher, url, headers, body) {
  const signal = AbortSignal.timeout(TIMEOUT);
  let response;
  try {
    // Sem redirecionamento: a chave nunca segue para outro endereço.
    response = await fetcher(url, { method: 'POST', redirect: 'error', signal, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  } catch { throw failure(label, 0, model); }
  if (!response.ok) { await response.body?.cancel(); throw failure(label, response.status, model); }
  return boundedJson(response);
}

// O Gemini usa os tipos em maiúsculas e não aceita additionalProperties.
export function geminiSchema(schema) {
  const out = { type: schema.type.toUpperCase() };
  for (const key of ['description', 'enum']) if (schema[key]) out[key] = schema[key];
  if (schema.items) out.items = geminiSchema(schema.items);
  if (schema.properties) { out.properties = Object.fromEntries(Object.entries(schema.properties).map(([name, value]) => [name, geminiSchema(value)])); out.required = schema.required; }
  return out;
}
async function callGemini({ key, model, system, messages, tools }, fetcher) {
  const data = await post('Gemini', model, fetcher, `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, { 'x-goog-api-key': key }, {
    systemInstruction: { parts: [{ text: system }] },
    contents: messages.map(item => ({ role: item.role === 'assistant' ? 'model' : 'user', parts: [{ text: item.text }] })),
    tools: [{ functionDeclarations: tools.map(tool => ({ name: tool.name, description: tool.description, parameters: geminiSchema(tool.schema) })) }],
    toolConfig: { functionCallingConfig: { mode: 'ANY' } }, generationConfig: { maxOutputTokens: 2048, candidateCount: 1 },
  });
  const candidate = data?.candidates?.[0];
  if (data?.promptFeedback?.blockReason) throw new ApiError(422, 'AGENT_AI_REFUSED', 'O Gemini preferiu não responder a esta mensagem.');
  if (candidate?.finishReason !== 'STOP' || !Array.isArray(candidate?.content?.parts)) throw invalid('Gemini');
  const parts = candidate.content.parts.filter(part => part && typeof part === 'object' && part.thought !== true);
  return { calls: parts.filter(part => part.functionCall).map(part => ({ name: part.functionCall.name, args: part.functionCall.args })),
    text: parts.filter(part => typeof part.text === 'string').map(part => part.text).join('\n').trim(), served_by: model };
}

async function callOpenAi({ key, model, system, messages, tools }, fetcher) {
  const data = await post('GPT', model, fetcher, 'https://api.openai.com/v1/responses', { authorization: `Bearer ${key}` }, {
    model, instructions: system,
    input: messages.map(item => ({ role: item.role, content: item.text })),
    tools: tools.map(tool => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.schema, strict: true })),
    tool_choice: 'required', parallel_tool_calls: false,
    // A OpenAI guarda as respostas por 30 dias se não for dito o contrário.
    store: false, max_output_tokens: 8000,
  });
  if (data?.status !== 'completed' || !Array.isArray(data.output)) throw invalid('GPT');
  const calls = [], texts = [];
  for (const item of data.output) {
    if (item?.type === 'function_call') {
      let args;
      try { args = JSON.parse(item.arguments); } catch { throw invalid('GPT'); }
      calls.push({ name: item.name, args });
    } else if (item?.type === 'message' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part?.type === 'refusal') throw new ApiError(422, 'AGENT_AI_REFUSED', 'O GPT preferiu não responder a esta mensagem.');
        if (part?.type === 'output_text' && typeof part.text === 'string') texts.push(part.text);
      }
    }
  }
  return { calls, text: texts.join('\n').trim(), served_by: data.model ?? model };
}

const callers = { gemini: callGemini, openai: callOpenAi, anthropic: callClaude };
// Quais IAs têm chave configurada no servidor.
export function availableProviders(providers) {
  return Object.fromEntries(Object.keys(aiCatalog).map(name => [name, Boolean(providers?.[name]?.key)]));
}
export async function callAi(providers, ai, request, fetcher, log = () => {}) {
  const key = providers?.[ai.provider]?.key;
  const label = aiCatalog[ai.provider]?.label ?? 'IA';
  if (!key) throw new ApiError(503, 'AGENT_AI_OFF', `O ${label} não está configurado no servidor: falta a chave ${aiCatalog[ai.provider]?.key}.`);
  const started = Date.now();
  try { return await callers[ai.provider]({ key, model: ai.model, ...request }, fetcher); }
  catch (error) {
    log({ event: 'agent_ai_failed', provider: ai.provider, code: error instanceof ApiError ? error.code : 'NETWORK_ERROR', elapsed_ms: Date.now() - started });
    if (error instanceof ApiError) throw error;
    throw new ApiError(503, 'AI_UNAVAILABLE', `O ${label} não respondeu. Tente de novo.`);
  }
}

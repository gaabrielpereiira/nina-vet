import test from 'node:test';
import assert from 'node:assert/strict';
import { availableProviders, callAi, geminiSchema } from '../server/src/ai-providers.mjs';
import { readConfig } from '../server/src/config.mjs';

const schema = { type: 'object', properties: { reply: { type: 'string', description: 'Mensagem' }, skills_used: { type: 'array', items: { type: 'string', enum: ['vacinas'] } } },
  required: ['reply', 'skills_used'], additionalProperties: false };
const request = { system: 'Regras', messages: [{ role: 'user', text: 'Oi' }, { role: 'assistant', text: 'Olá!' }, { role: 'user', text: 'Vacina?' }],
  tools: [{ name: 'reply_to_tutor', description: 'Responder', schema }] };
const keys = { gemini: { key: 'g'.repeat(30) }, openai: { key: 'sk-' + 'o'.repeat(30) }, anthropic: { key: 'sk-ant-' + 'a'.repeat(30) } };
function fake(reply) {
  const calls = [];
  const fetcher = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), headers: Object.fromEntries(new Headers(init.headers)), body, redirect: init.redirect });
    const [status, json] = reply(body, calls.length);
    return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json', 'request-id': 'req_teste' } });
  };
  return { calls, fetcher };
}
const claudeMessage = (content, stop_reason = 'tool_use') => ({ id: 'msg_teste', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content, stop_reason, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });

test('ai providers: Gemini gets its own schema format and a forced tool call', async () => {
  const { calls, fetcher } = fake(() => [200, { candidates: [{ finishReason: 'STOP', content: { parts: [{ functionCall: { name: 'reply_to_tutor', args: { reply: 'Oi!', skills_used: [] } } }] } }] }]);
  const answer = await callAi(keys, { provider: 'gemini', model: 'gemini-3.8-flash' }, request, fetcher);
  assert.deepEqual(answer.calls, [{ name: 'reply_to_tutor', args: { reply: 'Oi!', skills_used: [] } }]);
  const [call] = calls;
  assert.equal(call.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent');
  assert.deepEqual([call.headers['x-goog-api-key'], call.redirect, call.body.toolConfig.functionCallingConfig.mode], ['g'.repeat(30), 'error', 'ANY']);
  assert.deepEqual(call.body.contents.map(item => item.role), ['user', 'model', 'user']);
  assert.deepEqual(geminiSchema(schema), { type: 'OBJECT', properties: { reply: { type: 'STRING', description: 'Mensagem' }, skills_used: { type: 'ARRAY', items: { type: 'STRING', enum: ['vacinas'] } } }, required: ['reply', 'skills_used'] });
});

test('ai providers: GPT uses the Responses API with strict tools, one required call and nothing stored', async () => {
  const { calls, fetcher } = fake(() => [200, { id: 'resp_1', model: 'gpt-6.2-sol', status: 'completed', output: [
    { type: 'reasoning', id: 'rs_1', summary: [] },
    { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'reply_to_tutor', arguments: '{"reply":"Oi!","skills_used":["vacinas"]}', status: 'completed' }] }]);
  const answer = await callAi(keys, { provider: 'openai', model: 'gpt-6.2-sol' }, request, fetcher);
  assert.deepEqual(answer.calls, [{ name: 'reply_to_tutor', args: { reply: 'Oi!', skills_used: ['vacinas'] } }]);
  const [{ url, headers, body }] = calls;
  assert.equal(url, 'https://api.openai.com/v1/responses');
  assert.equal(headers.authorization, 'Bearer sk-' + 'o'.repeat(30));
  assert.deepEqual([body.model, body.instructions, body.store, body.tool_choice, body.parallel_tool_calls], ['gpt-6.2-sol', 'Regras', false, 'required', false]);
  assert.deepEqual(body.input, [{ role: 'user', content: 'Oi' }, { role: 'assistant', content: 'Olá!' }, { role: 'user', content: 'Vacina?' }]);
  assert.deepEqual(body.tools, [{ type: 'function', name: 'reply_to_tutor', description: 'Responder', parameters: schema, strict: true }]);
  const cases = [
    [() => [200, { status: 'incomplete', output: [] }], 'AI_INVALID_RESPONSE'],
    [() => [200, { status: 'completed', output: [{ type: 'function_call', name: 'reply_to_tutor', arguments: '{quebrado' }] }], 'AI_INVALID_RESPONSE'],
    [() => [200, { status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'não' }] }] }], 'AGENT_AI_REFUSED'],
    [() => [401, { error: {} }], 'AGENT_AI_AUTH'], [() => [404, { error: {} }], 'AGENT_AI_MODEL'], [() => [429, { error: {} }], 'AI_PROVIDER_LIMIT'], [() => [500, { error: {} }], 'AI_UNAVAILABLE']];
  for (const [reply, code] of cases) await assert.rejects(callAi(keys, { provider: 'openai', model: 'gpt-6.2-sol' }, request, fake(reply).fetcher), { code });
});

test('ai providers: Claude goes through the official SDK with strict tools, refusal fallback where available and no paid retries', async () => {
  const { calls, fetcher } = fake(() => [200, claudeMessage([{ type: 'thinking', thinking: '', signature: 'x' }, { type: 'tool_use', id: 'toolu_1', name: 'reply_to_tutor', input: { reply: 'Oi!', skills_used: [] } }])]);
  const answer = await callAi(keys, { provider: 'anthropic', model: 'claude-opus-5-5' }, request, fetcher);
  assert.deepEqual(answer.calls, [{ name: 'reply_to_tutor', args: { reply: 'Oi!', skills_used: [] } }]);
  const [{ url, headers, body }] = calls;
  assert.match(url, /^https:\/\/api\.anthropic\.com\/v1\/messages/);
  assert.equal(headers.authorization, 'Bearer sk-ant-' + 'a'.repeat(30));
  assert.match(headers['anthropic-beta'], /server-side-fallback-2026-07-01/);
  assert.deepEqual([body.model, body.system, body.fallbacks, body.tool_choice, body.output_config], ['claude-opus-5-5', 'Regras', 'default', { type: 'auto', disable_parallel_tool_use: true }, { effort: 'medium' }]);
  assert.deepEqual(body.tools, [{ name: 'reply_to_tutor', description: 'Responder', input_schema: schema, strict: true }]);
  assert.ok(!('thinking' in body) && !('temperature' in body));
  // Haiku has no server-side fallback: plain request, no beta header.
  const haiku = fake(() => [200, claudeMessage([{ type: 'text', text: 'Só texto.' }], 'end_turn')]);
  const plain = await callAi(keys, { provider: 'anthropic', model: 'claude-haiku-5-5' }, { ...request, messages: [{ role: 'assistant', text: 'Olá!' }, { role: 'user', text: 'Oi' }] }, haiku.fetcher);
  assert.deepEqual([plain.calls, plain.text, 'fallbacks' in haiku.calls[0].body, haiku.calls[0].headers['anthropic-beta'] ?? null], [[], 'Só texto.', false, null]);
  assert.deepEqual(haiku.calls[0].body.messages.map(item => item.role), ['user', 'assistant', 'user']);
  for (const [reply, code] of [[() => [200, claudeMessage([], 'refusal')], 'AGENT_AI_REFUSED'], [() => [200, claudeMessage([], 'max_tokens')], 'AI_INVALID_RESPONSE'],
    [() => [401, { type: 'error', error: { type: 'authentication_error', message: 'x' } }], 'AGENT_AI_AUTH'], [() => [404, { type: 'error', error: { type: 'not_found_error', message: 'x' } }], 'AGENT_AI_MODEL'],
    [() => [429, { type: 'error', error: { type: 'rate_limit_error', message: 'x' } }], 'AI_PROVIDER_LIMIT'], [() => [400, { type: 'error', error: { type: 'invalid_request_error', message: 'x' } }], 'AGENT_AI_REQUEST']]) {
    await assert.rejects(callAi(keys, { provider: 'anthropic', model: 'claude-opus-5-5' }, request, fake(reply).fetcher), { code });
  }
  const failing = fake(() => [500, { type: 'error', error: { type: 'api_error', message: 'x' } }]);
  await assert.rejects(callAi(keys, { provider: 'anthropic', model: 'claude-opus-5-5' }, request, failing.fetcher), { code: 'AI_UNAVAILABLE' });
  assert.equal(failing.calls.length, 1);
});

test('ai providers: each key is optional, a bad one only turns that AI off and none works without the AI switch', async () => {
  const env = { NODE_ENV: 'production', API_ORIGIN: 'https://api.nina.example.com', FRONTEND_ORIGIN: 'https://nina.example.com', DATABASE_URL: 'postgresql://nina_app:x@localhost/nina' };
  const on = readConfig({ ...env, AI_TESTS_ENABLED: 'true', GEMINI_API_KEY: 'g'.repeat(30), OPENAI_API_KEY: 'sk-' + 'o'.repeat(30), ANTHROPIC_API_KEY: 'chave com espaço' });
  assert.deepEqual(availableProviders(on.aiProviders), { gemini: true, openai: true, anthropic: false });
  const off = readConfig({ ...env, OPENAI_API_KEY: 'sk-' + 'o'.repeat(30), ANTHROPIC_API_KEY: 'sk-ant-' + 'a'.repeat(30) });
  assert.deepEqual(availableProviders(off.aiProviders), { gemini: false, openai: false, anthropic: false });
  await assert.rejects(callAi(on.aiProviders, { provider: 'anthropic', model: 'claude-opus-5-5' }, request, () => { throw new Error('não deve chamar'); }), { code: 'AGENT_AI_OFF', message: /ANTHROPIC_API_KEY/ });
});

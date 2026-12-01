// Claude pela biblioteca oficial da Anthropic. Recebe a conversa já montada e
// devolve as chamadas de ferramenta no formato comum dos fornecedores.
import Anthropic from '@anthropic-ai/sdk';
import { ApiError } from './errors.mjs';

// Modelos que aceitam o desvio automático para outro modelo quando recusam (refusal).
const withFallback = new Set(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5']);

export async function callClaude({ key, model, system, messages, tools }, fetcher, timeout = 45000) {
  // Sem novas tentativas automáticas: cada tentativa é cobrada.
  const client = new Anthropic({ apiKey: key, fetch: fetcher, timeout, maxRetries: 0 });
  // A conversa precisa começar pelo tutor.
  const turns = messages[0]?.role === 'assistant' ? [{ role: 'user', content: '(início da conversa)' }, ...messages] : messages;
  let response;
  try {
    response = await client.beta.messages.create({
      model, max_tokens: 16000, system,
      messages: turns.map(item => ({ role: item.role, content: item.text })),
      tools: tools.map(tool => ({ name: tool.name, description: tool.description, input_schema: tool.schema, strict: true })),
      // Os modelos atuais não aceitam chamada obrigatória: o texto da instrução pede uma ferramenta.
      tool_choice: { type: 'auto', disable_parallel_tool_use: true },
      output_config: { effort: 'medium' },
      ...(withFallback.has(model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}),
    });
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) throw new ApiError(503, 'AGENT_AI_AUTH', 'A chave do Claude foi recusada. Confira ANTHROPIC_API_KEY no servidor.');
    if (error instanceof Anthropic.NotFoundError) throw new ApiError(422, 'AGENT_AI_MODEL', `O Claude não reconhece o modelo “${model}”.`);
    if (error instanceof Anthropic.RateLimitError) throw new ApiError(503, 'AI_PROVIDER_LIMIT', 'O limite do Claude foi atingido. Tente mais tarde.');
    if (error instanceof Anthropic.BadRequestError) throw new ApiError(502, 'AGENT_AI_REQUEST', 'O Claude não aceitou o pedido. Tente outro modelo.');
    throw new ApiError(503, 'AI_UNAVAILABLE', 'O Claude não respondeu. Tente de novo.');
  }
  if (response.stop_reason === 'refusal') throw new ApiError(422, 'AGENT_AI_REFUSED', 'O Claude preferiu não responder a esta mensagem.');
  if (response.stop_reason === 'max_tokens') throw new ApiError(502, 'AI_INVALID_RESPONSE', 'A resposta do Claude veio incompleta. Tente de novo.');
  const calls = [], texts = [];
  for (const block of response.content ?? []) {
    if (block.type === 'tool_use') calls.push({ name: block.name, args: block.input });
    else if (block.type === 'text') texts.push(block.text);
  }
  return { calls, text: texts.join('\n').trim(), served_by: response.model ?? model };
}

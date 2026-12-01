// Agenda do VetSoft, só leitura: lista os eventos de um período para a Nina saber quais
// horários estão livres. Nada é criado, alterado ou cancelado no VetSoft. Da resposta
// saem só intervalos ocupados; nomes e observações dos eventos são descartados aqui.
import { ApiError } from './errors.mjs';
import { boundedJson, checkStatus } from './vetsoft-read-only.mjs';
import { readAgenda } from './agenda-availability.mjs';

const API = 'https://api.vetsoft.com.br';
const CACHE_MS = 5 * 60_000;
const PAGE = 100, PAGES = 5;
// O VetSoft às vezes ignora per_page e devolve tudo de uma vez.
const BODY_LIMIT = 4 * 1024 * 1024;
const invalid = () => new ApiError(502, 'VETSOFT_INVALID_RESPONSE', 'O VetSoft não retornou uma resposta válida.');
const unavailable = () => new ApiError(503, 'VETSOFT_UNAVAILABLE', 'A conexão com o VetSoft está temporariamente indisponível.');
const listOf = data => Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : Array.isArray(data?.data?.data) ? data.data.data : Array.isArray(data?.items) ? data.items : null;

export function createVetsoftAgenda(config, fetcher = fetch, log = () => {}, { loginLimit = async () => {}, timeout = 15000, now = () => Date.now() } = {}) {
  let session = null, cached = null, pending = null;
  const headers = () => ({ accept: 'application/json', 'content-type': 'application/json', 'X-Tenant': config.tenant, 'user-agent': 'NinaVet/1.0' });
  // Destino fixo, sem redirecionamento: a senha e o token nunca seguem para outro endereço.
  const call = (url, init, signal) => fetcher(url, { ...init, redirect: 'error', credentials: 'omit', cache: 'no-store', signal });

  async function login(signal) {
    // O VetSoft bloqueia a conta com 5 logins em 15 minutos: o token é reaproveitado.
    try { await loginLimit(); }
    catch (error) {
      if (error?.code === 'TOO_MANY_ATTEMPTS') throw new ApiError(503, 'VETSOFT_PROVIDER_LIMIT', 'O VetSoft limita os acessos. Aguarde alguns minutos e tente de novo.', error.retryAfter);
      throw error;
    }
    const response = await call(API + '/login', { method: 'POST', headers: headers(), body: JSON.stringify({ email: config.email, password: config.password }) }, signal);
    await checkStatus(response, true);
    const data = await boundedJson(response);
    if (typeof data?.access_token !== 'string' || !/^[\x21-\x7e]{1,8192}$/.test(data.access_token) ||
        typeof data.token_type !== 'string' || data.token_type.toLowerCase() !== 'bearer' ||
        !Number.isInteger(data.expires_in) || data.expires_in < 1 || data.expires_in > 86400) throw invalid();
    session = { token: data.access_token, until: now() + Math.max(30, data.expires_in - 120) * 1000 };
    return session.token;
  }
  async function page(path, signal) {
    const get = token => call(API + path, { method: 'GET', headers: { ...headers(), authorization: 'Bearer ' + token } }, signal);
    let response = await get(session && session.until > now() ? session.token : await login(signal));
    if (response.status === 401) { await response.body?.cancel(); session = null; response = await get(await login(signal)); }
    await checkStatus(response, false);
    return boundedJson(response, BODY_LIMIT);
  }
  async function events(from, to, signal) {
    const all = [];
    for (let number = 1; number <= PAGES; number++) {
      const query = new URLSearchParams({ dat_inicio: from, dat_fim: to, dat_evento_inicio: from, dat_evento_fim: to, per_page: String(PAGE), page: String(number) });
      const data = await page('/agenda?' + query, signal);
      const items = listOf(data);
      if (!items) throw invalid();
      all.push(...items);
      const last = Number(data?.meta?.last_page ?? data?.last_page);
      if (items.length !== PAGE || (last && number >= last)) return all;
    }
    // Agenda incompleta poderia esconder um horário ocupado: melhor não oferecer nenhum.
    throw new ApiError(502, 'VETSOFT_AGENDA_TOO_LARGE', 'A agenda do VetSoft veio grande demais para consultar agora.');
  }

  // Intervalos ocupados entre duas datas (AAAA-MM-DD), guardados por 5 minutos.
  return async function busyBetween(from, to) {
    if (!config?.enabled) throw new ApiError(503, 'VETSOFT_OFF', 'A conexão com o VetSoft não está ligada neste servidor.');
    const key = from + '|' + to;
    if (cached?.key === key && now() - cached.at < CACHE_MS) return cached.value;
    if (pending?.key === key) return pending.promise;
    const signal = AbortSignal.timeout(timeout), started = now();
    const promise = (async () => {
      try {
        const list = await events(from, to, signal);
        const { busy, unreadable } = readAgenda(list);
        // Formato desconhecido: nenhum horário é oferecido, para não sugerir um já ocupado.
        if (unreadable) throw new ApiError(502, 'VETSOFT_AGENDA_FORMAT', 'A agenda do VetSoft veio num formato que a Nina não reconhece.');
        const value = { busy: busy.filter(item => item.date >= from && item.date <= to), checked_at: new Date(now()).toISOString() };
        cached = { key, at: now(), value };
        log({ event: 'vetsoft_agenda_read', events: list.length, elapsed_ms: now() - started });
        return value;
      } catch (error) {
        log({ event: 'vetsoft_agenda_failed', code: signal.aborted ? 'TIMEOUT' : error instanceof ApiError ? error.code : 'NETWORK_ERROR', elapsed_ms: now() - started });
        if (error instanceof ApiError) throw error;
        throw unavailable();
      }
    })();
    pending = { key, promise };
    try { return await promise; } finally { if (pending?.promise === promise) pending = null; }
  };
}

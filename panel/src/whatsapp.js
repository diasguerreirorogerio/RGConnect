// Avisos pelo WhatsApp. Configure no .env:
//   WHATSAPP_PROVIDER   callmebot (grátis, para o seu próprio número) ou evolution (Evolution API v2, hospedada por você)
//   WHATSAPP_PHONE      número que recebe os avisos, com DDI e DDD (ex.: 5562999998888)
//   WHATSAPP_API_KEY    chave da CallMeBot, ou a apikey da Evolution API
//   WHATSAPP_API_URL    só evolution: endereço da Evolution API (ex.: http://host.docker.internal:8080)
//   WHATSAPP_INSTANCE   só evolution: nome da instância conectada ao WhatsApp que envia
//   WHATSAPP_AVISOS     offline (padrão: máquinas e redes que caem e voltam, disco quase cheio, problema na máquina e o resumo semanal) ou todos (os mesmos avisos do Telegram)
import { plainText } from './notifier.js';

export const WHATSAPP_PROVIDERS = ['callmebot', 'evolution'];

/** Avisos que vão para o WhatsApp com WHATSAPP_AVISOS=offline (o padrão). */
export const WHATSAPP_OFFLINE_KINDS = new Set(['offline', 'online', 'offline_rede', 'online_rede', 'teste', 'disco_cheio', 'problema_maquina', 'resumo_semanal', 'saida_internet', 'horario_acesso', 'pedido_ajuda', 'aparelho_local', 'pausa_avisos', 'certificado', 'velocidade', 'saude_servidor']);

/** Texto do WhatsApp a partir do HTML do Telegram: <b> vira *negrito*, o resto vira texto puro. */
export const toWhatsAppText = (html) => plainText(String(html ?? '').replace(/<\/?b>/g, '*'));

/** Lê a configuração do .env. Retorna { provider, problem }: problem explica por que ficou desligado (vazio = tudo certo). */
export function whatsappConfig(env = {}) {
  const provider = String(env.WHATSAPP_PROVIDER || '').trim().toLowerCase();
  const phone = String(env.WHATSAPP_PHONE || '').replace(/\D/g, '');
  const apiKey = String(env.WHATSAPP_API_KEY || '').trim();
  const apiUrl = String(env.WHATSAPP_API_URL || '').trim().replace(/\/+$/, '');
  const instance = String(env.WHATSAPP_INSTANCE || '').trim();
  let problem = '';
  if (!provider) problem = '';
  else if (!WHATSAPP_PROVIDERS.includes(provider)) problem = `WHATSAPP_PROVIDER "${provider}" não existe (use callmebot ou evolution)`;
  else if (phone.length < 10) problem = 'WHATSAPP_PHONE vazio ou curto demais (use DDI + DDD + número, ex.: 5562999998888)';
  else if (!apiKey) problem = 'WHATSAPP_API_KEY vazio';
  else if (provider === 'evolution' && !/^https?:\/\//.test(apiUrl)) problem = 'WHATSAPP_API_URL vazio ou sem http(s):// (obrigatório na Evolution API)';
  else if (provider === 'evolution' && !instance) problem = 'WHATSAPP_INSTANCE vazio (obrigatório na Evolution API)';
  return { provider, phone, apiKey, apiUrl, instance, problem, all: String(env.WHATSAPP_AVISOS || '').trim().toLowerCase() === 'todos' };
}

export function createWhatsApp({ env = {}, fetchImpl = fetch, log = console } = {}) {
  const cfg = whatsappConfig(env);
  const enabled = !!(cfg.provider && !cfg.problem);
  if (cfg.provider && cfg.problem) log.error(`Avisos pelo WhatsApp desligados: ${cfg.problem}.`);
  let listener = null;
  const setListener = (fn) => { listener = fn; };
  const record = (r) => { try { if (listener) listener(r); } catch (e) { log.error(`Histórico de avisos: ${e.message}`); } };
  // a chave nunca pode aparecer em mensagem de erro guardada
  const scrub = (t) => {
    let s = String(t);
    if (cfg.apiKey) s = s.split(cfg.apiKey).join('***').split(encodeURIComponent(cfg.apiKey)).join('***');
    return s;
  };

  function request(text) {
    const signal = AbortSignal.timeout(15000);
    if (cfg.provider === 'callmebot') {
      const url = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(`+${cfg.phone}`)}`
        + `&text=${encodeURIComponent(text)}&apikey=${encodeURIComponent(cfg.apiKey)}`;
      return fetchImpl(url, { method: 'GET', signal });
    }
    return fetchImpl(`${cfg.apiUrl}/message/sendText/${encodeURIComponent(cfg.instance)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: cfg.apiKey },
      body: JSON.stringify({ number: cfg.phone, text }),
      signal,
    });
  }

  // A CallMeBot responde 200 com uma página de texto mesmo quando recusa (chave errada, número não ativado).
  const callmebotRefused = (body) => /apikey is invalid|not (yet )?activated|\berror\b/i.test(body);

  /** Envia um texto já pronto para o WhatsApp. Nunca lança: retorna true/false e registra no histórico. */
  async function send(text, { kind = 'aviso' } = {}) {
    if (!enabled) return false;
    const shown = `[WhatsApp] ${text}`;
    try {
      const res = await request(text);
      const body = await res.text();
      if (!res.ok || (cfg.provider === 'callmebot' && callmebotRefused(body))) {
        const resumo = body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
        log.error(`WhatsApp (${cfg.provider}) respondeu ${res.status}: ${scrub(resumo)}`);
        record({ kind, ok: false, text: shown, error: scrub(`HTTP ${res.status}: ${resumo}`).slice(0, 200) });
        return false;
      }
      record({ kind, ok: true, text: shown });
      return true;
    } catch (e) {
      log.error(`Falha ao enviar aviso pelo WhatsApp: ${scrub(e.message)}`);
      record({ kind, ok: false, text: shown, error: scrub(e.message).slice(0, 200) });
      return false;
    }
  }

  return { enabled, provider: cfg.provider, problem: cfg.problem, all: cfg.all, send, setListener };
}

/**
 * Junta os canais: cada aviso vai para o Telegram (se configurado) e, conforme WHATSAPP_AVISOS e EMAIL_AVISOS, para o WhatsApp e o
 * e-mail (os dois recebem, por padrão, a mesma seleção de avisos). Tem a mesma cara do notifier do Telegram para quem só manda
 * avisos (enabled, send).
 */
export function createAlerts({ telegram, whatsapp, email = null }) {
  const tgOn = !!telegram?.enabled;
  const waOn = !!whatsapp?.enabled;
  const emOn = !!email?.alertsOn;
  const goesToWhatsApp = (kind) => waOn && (whatsapp.all || WHATSAPP_OFFLINE_KINDS.has(kind));
  const goesToEmail = (kind) => emOn && (email.all || WHATSAPP_OFFLINE_KINDS.has(kind));

  /** Resultado por canal: true (enviou), false (falhou) ou null (canal desligado ou não recebe esse aviso). */
  async function sendEach(html, opts = {}) {
    const kind = opts.kind || 'aviso';
    const [tg, wa, em] = await Promise.all([
      tgOn ? telegram.send(html, opts) : null,
      goesToWhatsApp(kind) ? whatsapp.send(toWhatsAppText(html), { kind }) : null,
      goesToEmail(kind) ? email.send(html, { kind }) : null,
    ]);
    return { telegram: tg, whatsapp: wa, email: em };
  }

  async function send(html, opts = {}) {
    const r = await sendEach(html, opts);
    return r.telegram === true || r.whatsapp === true || r.email === true;
  }

  return { enabled: tgOn || waOn || emOn, telegram: tgOn, whatsapp: waOn, email: emOn, send, sendEach };
}

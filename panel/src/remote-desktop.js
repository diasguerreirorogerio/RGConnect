// Ver a tela pelo navegador: Área de Trabalho Remota (RDP) aberta numa aba, pelo Apache Guacamole que roda no VPS.
//
// O painel não guarda senha nenhuma: gera, para quem pediu, um pacote que vale 1 minuto, assinado (HMAC-SHA256) e criptografado
// (AES-128-CBC) com a chave GUACAMOLE_JSON_KEY, no formato da extensão "JSON auth" do Guacamole. O Guacamole aceita o mesmo pacote
// mais de uma vez enquanto ele vale; por isso quem recebe o pacote é um link do painel de uso único (veja server.js). O Guacamole abre a
// conexão RDP com o IP da máquina na VPN e pede o usuário e a senha do Windows na tela. Para alcançar as lojas, o VPS precisa
// estar na rede de suporte pelo Tailscale (veja o README).
//
// Só administradores e técnicos. Fica no registro quem abriu e qual máquina; a duração aparece no registro de sessões quando o
// app da loja informa as conexões (1.5+), porque o Guacamole não avisa o painel quando a conexão termina.
import crypto from 'node:crypto';
import { GUACD_RECORDING_PATH } from './recordings.js';

export const GUAC_LINK_MS = 60e3;

export class RemoteError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

/** Configuração do .env. problem explica por que ficou desligado ('' = ligado ou não configurado). */
export function guacConfig(env = {}) {
  const raw = String(env.GUACAMOLE_JSON_KEY || '').trim();
  const publicUrl = String(env.PUBLIC_URL || '').replace(/\/+$/, '');
  const url = (String(env.GUACAMOLE_URL || '').trim() || `${publicUrl}/guacamole/`).replace(/\/*$/, '/');
  let problem = '';
  if (raw && !/^[0-9a-fA-F]{32}$/.test(raw)) problem = 'GUACAMOLE_JSON_KEY precisa ter 32 caracteres hexadecimais (gere com: openssl rand -hex 16)';
  else if (raw && !/^https?:\/\//.test(url)) problem = 'GUACAMOLE_URL precisa começar com https://';
  return { enabled: !!raw && !problem, key: raw && !problem ? Buffer.from(raw, 'hex') : null, url, problem };
}

/** Assina e criptografa o JSON como a extensão "JSON auth" do Guacamole espera (assinatura + JSON, AES-128-CBC com IV zerado). */
export function sealGuacData(json, key) {
  const sig = crypto.createHmac('sha256', key).update(json, 'utf8').digest();
  const cipher = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16));
  return Buffer.concat([cipher.update(Buffer.concat([sig, Buffer.from(json, 'utf8')])), cipher.final()]).toString('base64');
}

/** O caminho inverso (só para os testes conferirem o que o Guacamole vai ler). */
export function openGuacData(data, key) {
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, Buffer.alloc(16));
  const plain = Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]);
  const sig = plain.subarray(0, 32);
  const json = plain.subarray(32).toString('utf8');
  const ok = crypto.timingSafeEqual(sig, crypto.createHmac('sha256', key).update(json, 'utf8').digest());
  return { ok, data: JSON.parse(json) };
}

/**
 * Conexão RDP do Guacamole para uma máquina: sem usuário nem senha (o Guacamole pergunta na tela). Com `recordingName`, o guacd grava
 * a sessão (tela e mouse, nunca as teclas: recording-include-keys fica desligado) em /recordings/<nome> (veja recordings.js).
 */
export function rdpConnection({ ip, name, recordingName = '' }) {
  const recording = recordingName ? {
    'recording-path': GUACD_RECORDING_PATH,
    'recording-name': recordingName,
    'create-recording-path': 'true',
    'recording-include-keys': 'false',
  } : {};
  return {
    protocol: 'rdp',
    parameters: {
      hostname: ip,
      port: '3389',
      security: 'any',
      'ignore-cert': 'true',
      'resize-method': 'display-update',
      'server-layout': 'pt-br-qwerty',
      'client-name': 'RGConnect',
      'enable-drive': 'false',
      'enable-printing': 'false',
      'disable-upload': 'true',
      'disable-download': 'true',
      'enable-wallpaper': 'false',
      'disable-glyph-caching': 'false',
      ...recording,
    },
    name,
  };
}

/** Monta o endereço que abre a tela: pacote para quem pediu, com uma conexão só, que vence em 1 minuto. */
export function remoteLink(cfg, { actor, ip, name, recordingName = '', nowMs = Date.now() }) {
  if (!cfg.enabled) throw new RemoteError(cfg.problem || 'A tela pelo navegador não está configurada no VPS (falta GUACAMOLE_JSON_KEY no .env).', 503);
  const conn = rdpConnection({ ip, name, recordingName });
  const label = String(name).replace(/[^\p{L}\p{N} ._-]/gu, '').slice(0, 60) || 'maquina';
  const payload = {
    username: `rgconnect-${String(actor).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 40)}`,
    expires: nowMs + GUAC_LINK_MS,
    connections: { [label]: { protocol: conn.protocol, parameters: conn.parameters } },
  };
  const data = sealGuacData(JSON.stringify(payload), cfg.key);
  return { url: `${cfg.url}?data=${encodeURIComponent(data)}`, expires: new Date(payload.expires).toISOString() };
}

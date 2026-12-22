import { buildPolicy, policyToString, routesFromNodes, normalizePorts, portList } from './policy.js';
import { normalizeSchedule, parseSchedule, describeSchedule, accessState, ScheduleError, OPEN_DEFAULT_HOURS, OPEN_MAX_HOURS } from './schedule.js';
import { sqlTime, isoTime } from './sessions-log.js';
import { pausedUntilMs } from './alert-pause.js';
import { parseServices, QuickError } from './quick-actions.js';
import { parseIPv4Cidr, toVia, fromVia, describeRoute, routerCommands, isExitRoute, MAX_SITE_ID } from './routes.js';
import crypto from 'node:crypto';
import { hashPassword, verifyPassword, randomCode, safeEqualStrings } from './auth.js';

export class UserError extends Error {
  constructor(message, status = 400, code = '') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Tamanho mínimo da senha de uma rede (quem a acerta recebe uma chave de entrada). */
export const MIN_NETWORK_PASSWORD = 10;
/** Acesso temporário: no máximo 7 dias. */
export const MAX_TEMP_HOURS = 168;
function checkNetworkPassword(p) {
  if (!p || String(p).length < MIN_NETWORK_PASSWORD) {
    throw new UserError(`A senha da rede precisa ter pelo menos ${MIN_NETWORK_PASSWORD} caracteres.`);
  }
}

const NETWORK_NAME_RE = /^[a-z][a-z0-9-]{1,31}$/;
const HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export function normalizeHostname(name) {
  const h = String(name || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().trim()
    .replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 63);
  if (!HOSTNAME_RE.test(h)) throw new UserError('Nome da máquina inválido. Use letras, números e hífen.');
  return h;
}

function servicesOrError(input) {
  try { return parseServices(input); } catch (e) { if (e instanceof QuickError) throw new UserError(e.message); throw e; }
}

function parsePorts(input) {
  try { return normalizePorts(input); } catch (e) { throw new UserError(e.message); }
}

const openUntilMs = (n) => (n && n.open_until ? Date.parse(isoTime(n.open_until)) : null);

function toNetworkDto(n, t = Date.now()) {
  const sched = n.is_support ? null : parseSchedule(n.access_schedule);
  const state = accessState(n, t, openUntilMs(n));
  return {
    id: n.id,
    name: n.name,
    displayName: n.display_name,
    description: n.description,
    isSupport: !!n.is_support,
    joinEnabled: !!n.join_enabled,
    requireApproval: !!n.require_approval,
    notifyOffline: !!n.notify_offline,
    // testar a velocidade da internet de madrugada (app 1.14+)
    speedTest: !!n.speed_test,
    requireConsent: !!n.require_consent,
    quickServices: n.quick_services || '',
    // [] = todas as portas
    allowedPorts: portList(n),
    maxMembers: n.max_members,
    createdAt: n.created_at,
    // horário de acesso: null = sem restrição; accessOpen = alguém de fora pode alcançar agora
    schedule: sched,
    scheduleText: describeSchedule(sched),
    accessOpen: state.open,
    openUntil: state.override ? isoTime(n.open_until) : null,
    // avisos pausados até (null = não pausados)
    alertsPausedUntil: pausedUntilMs(n, t) !== null ? isoTime(n.alerts_paused_until) : null,
  };
}

function routeInfo(node) {
  const available = (node.availableRoutes || []).filter((r) => !isExitRoute(r));
  const approved = (node.approvedRoutes || []).filter((r) => !isExitRoute(r));
  const serving = new Set(node.subnetRoutes || []);
  const all = [...new Set([...approved, ...available])].sort();
  return all.map((r) => ({
    ...describeRoute(r),
    advertised: available.includes(r),
    approved: approved.includes(r),
    serving: serving.has(r),
  }));
}

export function toMemberDto(node, magicDomain) {
  const name = node.givenName || node.name;
  return {
    routes: routeInfo(node),
    id: String(node.id),
    name,
    hostname: node.name,
    fqdn: magicDomain ? `${name}.${magicDomain}` : name,
    ips: node.ipAddresses || [],
    ipv4: (node.ipAddresses || []).find((ip) => ip.includes('.')) || '',
    online: !!node.online,
    lastSeen: node.lastSeen || null,
    createdAt: node.createdAt || null,
    expiry: node.expiry || null,
    // chave da máquina revogada (expirada) no Headscale: ela não conecta mais até entrar de novo
    expired: isPast(node.expiry),
    network: node.user?.name || '',
  };
}

/** Data válida (o Headscale usa 0001-01-01 para "sem data") e já passada. */
export function isPast(iso, now = Date.now()) {
  const t = Date.parse(iso || '');
  return !Number.isNaN(t) && new Date(t).getUTCFullYear() >= 2000 && t <= now;
}

/** O código de registro do Headscale (hskey-authreq-...). Aceita o código, o endereço da página ou o comando inteiro colado. */
// o Headscale 0.29 gera o código com tamanho fixo: o prefixo e mais 24 caracteres (38 no total)
const AUTH_ID_RE = /hskey-authreq-[A-Za-z0-9_-]{24}(?![A-Za-z0-9_-])/;
export const extractAuthId = (text) => { const m = String(text || '').match(AUTH_ID_RE); return m ? m[0] : null; };

const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;

/**
 * Saúde que o app Windows informa junto com a versão. É autodeclarada e só serve para exibir selos na lista de máquinas:
 * nunca vira decisão de acesso. Código que o painel não conhece é ignorado (apps mais novos que o painel).
 */
export const HEALTH_CODES = {
  sem_tailscale: { level: 'fail', label: 'Tailscale não instalado', hint: 'O app instala sozinho ao entrar em uma rede.' },
  servico_parado: { level: 'fail', label: 'serviço do Tailscale parado', hint: 'Reiniciar o computador ou iniciar o serviço "Tailscale" no Windows.' },
  servidor_antigo: { level: 'warn', label: 'usa o servidor antigo', hint: 'Está conectada pelo endereço antigo do servidor de controle. No app: Rede > Sair da rede e entrar de novo.' },
  tailscale_aviso: { level: 'warn', label: 'aviso do Tailscale', hint: 'O cliente Tailscale da máquina informa um problema. Abra o app e use Ferramentas > Verificar esta máquina.' },
  dns: { level: 'warn', label: 'nomes não resolvem', hint: 'Os nomes das máquinas (.rgconnect.internal) não resolvem nela. Use o IP, ou saia da rede e entre de novo.' },
  rdp_porta: { level: 'warn', label: 'RDP sem porta', hint: 'A Área de Trabalho Remota está ligada, mas a porta 3389 não está escutando.' },
  rdp_firewall: { level: 'warn', label: 'RDP bloqueado no firewall', hint: 'O firewall do Windows não libera a Área de Trabalho Remota.' },
  rdp_desligado: { level: 'info', label: 'RDP desligado', hint: 'A Área de Trabalho Remota está desligada nesta máquina. Só importa se for preciso acessá-la por RDP.' },
  // app 1.11: saúde do Windows. Só aparecem na tela (alert: false): não geram aviso no Telegram nem no WhatsApp.
  reinicio_pendente: { level: 'warn', alert: false, label: 'Windows esperando reiniciar', hint: 'Uma atualização do Windows só termina depois de reiniciar o computador.' },
  windows_desatualizado: { level: 'warn', alert: false, label: 'Windows sem atualizações', hint: 'A última atualização instalada tem mais de 45 dias. Abra o Windows Update e procure atualizações.' },
  antivirus_desligado: { level: 'warn', alert: false, label: 'antivírus desligado', hint: 'A Central de Segurança do Windows não mostra nenhum antivírus ligado. Abra Segurança do Windows > Proteção contra vírus e ameaças.' },
  tailscale_antigo: { level: 'warn', alert: false, label: 'Tailscale antigo', hint: 'O cliente Tailscale desta máquina é mais antigo que o recomendado. Baixe a versão atual em tailscale.com/download e instale por cima.' },
};
const HEALTH_ORDER = { fail: 0, warn: 1, info: 2 };
const HEALTH_MAX_AGE_MS = 48 * 3600e3;
const HEALTH_MAX_ITEMS = 16;

/** Só códigos conhecidos, sem repetir. `undefined`/não-lista = "não informou" (mantém o que havia). */
export function cleanHealth(raw) {
  if (!Array.isArray(raw)) return null;
  return [...new Set(raw.slice(0, HEALTH_MAX_ITEMS).map(String).filter((c) => Object.hasOwn(HEALTH_CODES, c)))];
}

/** Compara versões 1.2.3: negativo se a < b, 0 se iguais, positivo se a > b. */
export function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

export function createService({ db, hs, loginServer, publicUrl, magicDomain, currentAppVersion = () => null, now = () => Date.now() }) {
  const getNetwork = (id) => db.prepare('SELECT * FROM networks WHERE id = ?').get(id);
  const getNetworkByName = (name) => db.prepare('SELECT * FROM networks WHERE name = ?').get(name);
  const allNetworks = () => db.prepare('SELECT * FROM networks ORDER BY display_name COLLATE NOCASE').all();

  const allLinks = () => db.prepare(`
    SELECT l.id, l.created_at, l.created_by, l.machines, f.id AS from_id, f.name AS from_name, f.display_name AS from_display,
           t.id AS to_id, t.name AS to_name, t.display_name AS to_display
    FROM network_links l JOIN networks f ON f.id = l.from_id JOIN networks t ON t.id = l.to_id
    ORDER BY f.display_name COLLATE NOCASE, t.display_name COLLATE NOCASE`).all();
  const linkMachineIds = (l) => { try { const a = JSON.parse(l.machines || 'null'); return Array.isArray(a) ? a.map(String) : null; } catch { return null; } };
  // Ligação só para algumas máquinas: vira os IPs delas (máquina removida deixa de contar; se nenhuma sobra, a ligação não libera nada).
  const linkPairs = (nodes) => allLinks().map((l) => {
    const ids = linkMachineIds(l);
    if (!ids) return { from: l.from_name, to: l.to_name };
    const srcIps = nodes.filter((x) => x.user?.name === l.from_name && ids.includes(String(x.id)))
      .flatMap((x) => x.ipAddresses || []);
    return { from: l.from_name, to: l.to_name, srcIps };
  });

  // ---------- horário de acesso ----------

  /** Nomes das redes fora do horário agora (a rede de suporte nunca entra). */
  const closedNetworks = (nets = allNetworks(), t = now()) => nets.filter((n) => !accessState(n, t, openUntilMs(n)).open).map((n) => n.name).sort();
  let appliedClosed = null;   // situação usada na última política enviada (null = ainda não enviada por este processo)

  // regras extras de outros módulos (backup do banco da loja), recebem a lista de máquinas
  let extraGrants = () => [];
  const setExtraGrants = (fn) => { extraGrants = fn; };

  async function syncPolicy() {
    const nodes = await hs.listNodes();
    const nets = allNetworks();
    const closed = closedNetworks(nets);
    const policy = policyToString(buildPolicy(nets, routesFromNodes(nodes), linkPairs(nodes), closed, extraGrants(nodes)));
    await hs.setPolicy(policy);
    appliedClosed = closed.join(',');
    return policy;
  }

  /**
   * Roda a cada minuto: se alguma rede entrou ou saiu do horário (ou a exceção acabou), refaz a política.
   * Devolve as mudanças [{ name, display, closed }] (vazio quando nada mudou). Se o Headscale falhar, tenta no minuto seguinte.
   */
  async function sweepSchedules() {
    const nets = allNetworks();
    const closed = closedNetworks(nets);
    const key = closed.join(',');
    if (key === appliedClosed) return [];
    const before = new Set(appliedClosed === null ? [] : appliedClosed.split(',').filter(Boolean));
    const first = appliedClosed === null;
    await syncPolicy();
    // exceções vencidas: limpa o campo
    db.prepare("UPDATE networks SET open_until = '' WHERE open_until != '' AND open_until <= ?").run(sqlTime(now()));
    if (first) return [];
    const changes = [];
    for (const n of nets) {
      const isClosed = closed.includes(n.name);
      if (isClosed !== before.has(n.name)) changes.push({ name: n.name, display: n.display_name || n.name, closed: isClosed });
    }
    return changes;
  }

  const isNetworkClosed = (name) => closedNetworks().includes(name);

  /** Abre a rede fora do horário por 1 a 24 horas (administrador). */
  async function openNetwork(id, hours) {
    const n = getNetwork(id);
    if (!n) throw new UserError('Rede não encontrada.', 404);
    if (!parseSchedule(n.access_schedule) || n.is_support) throw new UserError('Esta rede não tem horário de acesso.');
    const h = hours === undefined || hours === null || hours === '' ? OPEN_DEFAULT_HOURS : Number(hours);
    if (!Number.isInteger(h) || h < 1 || h > OPEN_MAX_HOURS) throw new UserError(`Informe de 1 a ${OPEN_MAX_HOURS} horas.`);
    const until = now() + h * 3600e3;
    db.prepare('UPDATE networks SET open_until = ? WHERE id = ?').run(sqlTime(until), id);
    try { await syncPolicy(); } catch (e) { db.prepare('UPDATE networks SET open_until = ? WHERE id = ?').run(n.open_until || '', id); throw e; }
    return { ...toNetworkDto(getNetwork(id), now()), hours: h, until: isoTime(sqlTime(until)) };
  }

  /** Encerra a exceção agora (volta a valer o horário). */
  async function closeNetworkOverride(id) {
    const n = getNetwork(id);
    if (!n) throw new UserError('Rede não encontrada.', 404);
    if (!n.open_until) throw new UserError('Esta rede não está aberta fora do horário.', 404);
    db.prepare("UPDATE networks SET open_until = '' WHERE id = ?").run(id);
    await syncPolicy();
    return toNetworkDto(getNetwork(id), now());
  }

  // Garante que toda rede do painel tem um usuário correspondente no Headscale.
  async function syncUsers() {
    const users = await hs.listUsers();
    const byName = new Map(users.map((u) => [u.name, u]));
    for (const n of allNetworks()) {
      let u = byName.get(n.name);
      if (!u) u = await hs.createUser(n.name, n.display_name);
      if (String(u.id) !== String(n.hs_user_id)) {
        db.prepare('UPDATE networks SET hs_user_id = ? WHERE id = ?').run(String(u.id), n.id);
      }
    }
  }

  async function startupSync() {
    await syncUsers();
    await syncPolicy();
  }

  async function overview() {
    const nodes = await hs.listNodes();
    return allNetworks().map((n) => {
      const members = nodes.filter((x) => x.user?.name === n.name);
      return {
        ...toNetworkDto(n, now()),
        siteId: n.id,
        pendingCount: db.prepare(`SELECT COUNT(*) AS c FROM join_requests WHERE network_id = ? AND status = 'pending'
          AND created_at > datetime('now', '-1 day')`).get(n.id).c,
        subnetCount: members.reduce((acc, m) => acc + (m.approvedRoutes || []).filter((r) => !isExitRoute(r)).length, 0),
        memberCount: members.length,
        onlineCount: members.filter((m) => m.online).length,
      };
    });
  }

  async function createNetwork({ name, displayName, description = '', password, isSupport = false, maxMembers = 50, requireApproval, notifyOffline = false, allowedPorts = '', speedTest = false, requireConsent = false, quickServices = '' }) {
    // A rede de suporte alcança todas as outras: por padrão, entrar nela exige aprovação.
    if (requireApproval === undefined) requireApproval = !!isSupport;
    name = String(name || '').trim().toLowerCase();
    if (!NETWORK_NAME_RE.test(name)) {
      throw new UserError('Nome técnico inválido: 2 a 32 caracteres, começando por letra, só letras minúsculas, números e hífen.');
    }
    if (getNetworkByName(name)) throw new UserError('Já existe uma rede com esse nome.', 409);
    checkNetworkPassword(password);
    maxMembers = Number(maxMembers);
    if (!Number.isInteger(maxMembers) || maxMembers < 1 || maxMembers > 1000) throw new UserError('Limite de membros inválido.');
    displayName = String(displayName || name).trim().slice(0, 80);
    const ports = parsePorts(allowedPorts);
    const services = servicesOrError(quickServices);

    const existing = (await hs.listUsers()).find((u) => u.name === name);
    const user = existing || (await hs.createUser(name, displayName));
    const info = db.prepare(`
      INSERT INTO networks (name, display_name, description, password_hash, hs_user_id, is_support, max_members, require_approval, notify_offline, allowed_ports, speed_test, require_consent, quick_services)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(name, displayName, String(description).slice(0, 300), hashPassword(String(password)),
      String(user.id), isSupport ? 1 : 0, maxMembers, requireApproval ? 1 : 0, notifyOffline ? 1 : 0, ports, speedTest ? 1 : 0, requireConsent ? 1 : 0, services);
    await syncPolicy();
    return toNetworkDto(getNetwork(info.lastInsertRowid), now());
  }

  async function updateNetwork(id, patch) {
    const n = getNetwork(id);
    if (!n) throw new UserError('Rede não encontrada.', 404);
    const fields = [];
    const values = [];
    if (patch.displayName !== undefined) { fields.push('display_name = ?'); values.push(String(patch.displayName).trim().slice(0, 80) || n.name); }
    if (patch.description !== undefined) { fields.push('description = ?'); values.push(String(patch.description).slice(0, 300)); }
    if (patch.joinEnabled !== undefined) { fields.push('join_enabled = ?'); values.push(patch.joinEnabled ? 1 : 0); }
    if (patch.notifyOffline !== undefined) { fields.push('notify_offline = ?'); values.push(patch.notifyOffline ? 1 : 0); }
    if (patch.speedTest !== undefined) { fields.push('speed_test = ?'); values.push(patch.speedTest ? 1 : 0); }
    if (patch.requireConsent !== undefined) { fields.push('require_consent = ?'); values.push(patch.requireConsent ? 1 : 0); }
    if (patch.quickServices !== undefined) { fields.push('quick_services = ?'); values.push(servicesOrError(patch.quickServices)); }
    if (patch.requireApproval !== undefined) { fields.push('require_approval = ?'); values.push(patch.requireApproval ? 1 : 0); }
    if (patch.isSupport !== undefined) { fields.push('is_support = ?'); values.push(patch.isSupport ? 1 : 0); }
    const ports = patch.allowedPorts !== undefined ? parsePorts(patch.allowedPorts) : null;
    if (ports !== null) { fields.push('allowed_ports = ?'); values.push(ports); }
    let schedule = null;
    if (patch.schedule !== undefined) {
      try { schedule = normalizeSchedule(patch.schedule); } catch (e) { if (e instanceof ScheduleError) throw new UserError(e.message); throw e; }
      const willBeSupport = patch.isSupport !== undefined ? !!patch.isSupport : !!n.is_support;
      if (schedule && willBeSupport) throw new UserError('A rede de suporte não tem horário de acesso: é ela que acessa as outras.');
      fields.push('access_schedule = ?'); values.push(schedule);
      if (!schedule) { fields.push("open_until = ''"); }
    }
    if (patch.maxMembers !== undefined) {
      const m = Number(patch.maxMembers);
      if (!Number.isInteger(m) || m < 1 || m > 1000) throw new UserError('Limite de membros inválido.');
      fields.push('max_members = ?'); values.push(m);
    }
    if (patch.password) {
      checkNetworkPassword(patch.password);
      fields.push('password_hash = ?'); values.push(hashPassword(String(patch.password)));
    }
    if (patch.isSupport && patch.schedule === undefined && parseSchedule(n.access_schedule)) { fields.push("access_schedule = ''", "open_until = ''"); }
    if (fields.length) db.prepare(`UPDATE networks SET ${fields.join(', ')} WHERE id = ?`).run(...values, id);
    const supportChanged = patch.isSupport !== undefined && !!patch.isSupport !== !!n.is_support;
    const scheduleChanged = schedule !== null && schedule !== (n.access_schedule || '');
    if (supportChanged || scheduleChanged || (ports !== null && ports !== (n.allowed_ports || ''))) await syncPolicy();
    return toNetworkDto(getNetwork(id), now());
  }

  // ---------- ligações entre redes ----------

  const toLinkDto = (l, nodes = []) => {
    const ids = linkMachineIds(l);
    return {
    id: l.id,
    from: { id: l.from_id, name: l.from_name, displayName: l.from_display },
    to: { id: l.to_id, name: l.to_name, displayName: l.to_display },
    createdBy: l.created_by,
    createdAt: l.created_at,
    // null = todas as máquinas da rede de origem
    machines: ids ? ids.map((id) => { const n = nodes.find((x) => String(x.id) === id); return { id, name: n ? (n.givenName || n.name) : '(removida)' }; }) : null,
    };
  };
  async function listLinks() {
    const rows = allLinks();
    const nodes = rows.some((l) => l.machines) ? await hs.listNodes() : [];
    return rows.map((l) => toLinkDto(l, nodes));
  }

  /**
   * Cria a ligação "de → para" (as máquinas de "de" iniciam conexões para "para"). Com `both`, cria também a volta.
   * Devolve só as ligações criadas agora; se todas já existiam, é 409.
   */
  async function createLinks({ fromId, toId, both = false, machines }, actor = '') {
    const from = getNetwork(Number(fromId));
    const to = getNetwork(Number(toId));
    if (!from || !to) throw new UserError('Rede não encontrada.', 404);
    if (from.id === to.id) throw new UserError('Escolha duas redes diferentes.');
    // `machines`: só essas máquinas da rede de origem iniciam conexões (e só elas aparecem na rede alcançada)
    let machinesJson = '';
    if (machines !== undefined && machines !== null) {
      if (both) throw new UserError('Escolher máquinas só vale para ligação de um sentido.');
      if (!Array.isArray(machines) || !machines.length) throw new UserError('Escolha pelo menos uma máquina.');
      const own = new Set((await hs.listNodes(from.name)).map((x) => String(x.id)));
      const ids = [...new Set(machines.map(String))];
      if (ids.some((id) => !own.has(id))) throw new UserError('Máquina não encontrada na rede de origem.', 404);
      machinesJson = JSON.stringify(ids);
    }
    const pairs = both ? [[from, to], [to, from]] : [[from, to]];
    const ins = db.prepare('INSERT OR IGNORE INTO network_links (from_id, to_id, created_by, machines) VALUES (?, ?, ?, ?)');
    const created = [];
    for (const [a, b] of pairs) {
      if (ins.run(a.id, b.id, String(actor).slice(0, 40), machinesJson).changes) created.push([a, b]);
    }
    if (!created.length) throw new UserError('Essa ligação já existe.', 409);
    try { await syncPolicy(); } catch (e) {
      // sem política nova a ligação não vale: desfaz para o painel não mostrar o que o Headscale não aplicou
      for (const [a, b] of created) db.prepare('DELETE FROM network_links WHERE from_id = ? AND to_id = ?').run(a.id, b.id);
      throw e;
    }
    const keys = new Set(created.map(([a, b]) => `${a.id}>${b.id}`));
    return { links: (await listLinks()).filter((l) => keys.has(`${l.from.id}>${l.to.id}`)), supportNote: !!(from.is_support || to.is_support) };
  }

  /**
   * Mapa de acesso entre redes: quem inicia conexões para quem. Sai das mesmas fontes que a política do Headscale
   * (redes de suporte e ligações), então o que aparece aqui é o que está valendo. `visibleTo` diz quais máquinas da origem
   * aparecem na rede de destino: o Tailscale mostra a máquina a quem pode falar com ela e a quem ela pode falar.
   */
  async function accessMap() {
    const nets = allNetworks();
    const links = await listLinks();
    const nodes = await hs.listNodes();
    const dto = (n) => ({ id: n.id, name: n.name, displayName: n.display_name });
    const count = (n) => nodes.filter((x) => x.user?.name === n.name).length;
    const edges = [];
    for (const s of nets.filter((n) => n.is_support)) {
      for (const t of nets) {
        if (t.id !== s.id) edges.push({ kind: 'suporte', from: dto(s), to: dto(t), machines: null, active: true });
      }
    }
    for (const l of links) {
      const from = nets.find((n) => n.id === l.from.id);
      if (!from || from.is_support) continue;   // rede de suporte já alcança tudo: a política ignora a ligação
      // ligação só de algumas máquinas, e todas saíram da rede: não libera nada (a política não cria a regra)
      const alive = l.machines ? l.machines.filter((m) => m.name !== '(removida)') : null;
      edges.push({
        kind: 'ligacao', linkId: l.id, from: l.from, to: l.to,
        machines: l.machines ? l.machines.map((m) => m.name) : null,
        active: !l.machines || alive.length > 0,
      });
    }
    return {
      networks: nets.map((n) => ({ ...dto(n), isSupport: !!n.is_support, machineCount: count(n), allowedPorts: portList(n) })),
      edges,
    };
  }

  async function deleteLink(id) {
    const row = allLinks().find((l) => l.id === Number(id));
    if (!row) throw new UserError('Ligação não encontrada.', 404);
    db.prepare('DELETE FROM network_links WHERE id = ?').run(row.id);
    await syncPolicy();
    return toLinkDto(row);   // sem nomes das máquinas: a ligação já foi removida
  }

  async function deleteNetwork(id) {
    const n = getNetwork(id);
    if (!n) throw new UserError('Rede não encontrada.', 404);
    const nodes = await hs.listNodes(n.name);
    for (const node of nodes) await hs.deleteNode(node.id);
    for (const k of await hs.listPreAuthKeys()) {
      if (k.user?.name === n.name && !k.used) {
        try { await hs.expirePreAuthKey(k.id); } catch { /* chave já expirada */ }
      }
    }
    db.prepare('DELETE FROM networks WHERE id = ?').run(id);
    await syncPolicy();
    if (n.hs_user_id) {
      try { await hs.deleteUser(n.hs_user_id); } catch { /* usuário pode ter chaves antigas; não impede a remoção da rede */ }
    }
    return { removedMembers: nodes.length };
  }

  // ---------- versão do app Windows ----------

  /**
   * O app informa a própria versão (e o IP dele na VPN). É autodeclarado e só serve para exibir "desatualizado":
   * sem prova de que quem escreve é a máquina, nunca vira decisão de acesso. Só grava se o IP é de uma máquina conhecida.
   */
  async function recordAppVersion(ip, version, health) {
    if (!VERSION_RE.test(String(version || ''))) throw new UserError('Versão inválida.');
    const nodes = await hs.listNodes();
    const known = nodes.some((x) => (x.ipAddresses || []).includes(String(ip)));
    if (!known) return false;
    // sem `health` no pedido (app antigo), o que já estava gravado é mantido; lista vazia limpa
    const clean = cleanHealth(health);
    const healthJson = clean ? JSON.stringify(clean) : null;
    db.prepare(`
      INSERT INTO app_versions (ip, version, reported_at, health) VALUES (?, ?, datetime('now'), COALESCE(?, '[]'))
      ON CONFLICT(ip) DO UPDATE SET version = excluded.version, reported_at = excluded.reported_at, health = COALESCE(?, app_versions.health)
    `).run(String(ip), String(version), healthJson, healthJson);
    db.prepare("DELETE FROM app_versions WHERE reported_at < datetime('now', '-120 days')").run();
    return true;
  }

  function withAppVersion(dto) {
    const row = dto.ipv4 ? db.prepare('SELECT version, reported_at, health FROM app_versions WHERE ip = ?').get(dto.ipv4) : null;
    const current = currentAppVersion();
    // informação velha (máquina sem abrir o app há mais de 48 h) não vira selo: não dá para saber se ainda vale
    const fresh = row && Date.now() - Date.parse(row.reported_at.replace(' ', 'T') + 'Z') < HEALTH_MAX_AGE_MS;
    let codes = [];
    if (fresh) { try { codes = cleanHealth(JSON.parse(row.health)) || []; } catch { codes = []; } }
    const health = codes.map((code) => ({ code, ...HEALTH_CODES[code] }))
      .sort((a, b) => HEALTH_ORDER[a.level] - HEALTH_ORDER[b.level]);
    return {
      ...dto,
      health,
      appVersion: row ? row.version : null,
      appReportedAt: row ? row.reported_at.replace(' ', 'T') + 'Z' : null,
      appOutdated: !!(row && current && compareVersions(row.version, current) < 0),
      appLatest: current,
    };
  }

  async function members(networkId) {
    const n = getNetwork(networkId);
    if (!n) throw new UserError('Rede não encontrada.', 404);
    const nodes = await hs.listNodes(n.name);
    const temp = matchTempAccess(await hs.listNodes());
    return nodes.map((x) => withTemp(withAppVersion(toMemberDto(x, magicDomain)), temp))
      .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  }

  const withTemp = (dto, temp) => {
    const row = temp.get(dto.id);
    return row ? { ...dto, tempUntil: row.expires_at.replace(' ', 'T') + 'Z' } : { ...dto, tempUntil: null };
  };

  async function findNode(nodeId) {
    const node = (await hs.listNodes()).find((x) => String(x.id) === String(nodeId));
    if (!node) throw new UserError('Máquina não encontrada.', 404);
    return node;
  }

  /** Busca máquinas em todas as redes por nome, IP, nome DNS, nome da rede ou anotação (só para a equipe, que recebe `notes`). */
  async function searchMachines(q, { networks = null, notes = null } = {}) {
    const norm = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const term = norm(q).trim();
    const nets = new Map(allNetworks().map((n) => [n.name, n]));
    const nodes = await hs.listNodes();
    const out = [];
    for (const node of nodes) {
      const n = nets.get(node.user?.name);
      if (!n || (networks && !networks.includes(n.id))) continue;
      const m = toMemberDto(node, magicDomain);
      const note = notes ? notes.get(String(node.id)) || null : null;
      const hay = norm([m.name, m.hostname, m.fqdn, ...m.ips, n.name, n.display_name, ...m.routes.map((r) => r.cidr), note?.note || ''].join(' '));
      if (term && !term.split(/\s+/).every((w) => hay.includes(w))) continue;
      out.push({ ...m, networkId: n.id, networkDisplay: n.display_name, ...(notes ? { note: note?.note || '' } : {}) });
    }
    out.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
    return { total: out.length, results: out.slice(0, 100) };
  }

  /** Arquivo .rdp para abrir a Área de Trabalho Remota da máquina. */
  async function rdpFile(nodeId, { networks = null } = {}) {
    const node = await findNode(nodeId);
    if (networks) {
      const n = getNetworkByName(node.user?.name || '');
      if (!n || !networks.includes(n.id)) throw new UserError('Máquina não encontrada.', 404);
    }
    const m = toMemberDto(node, magicDomain);
    if (!m.ipv4) throw new UserError('A máquina não tem IP na rede.', 404);
    const lines = [
      `full address:s:${m.ipv4}`,
      'prompt for credentials:i:1',
      'administrative session:i:0',
      'screen mode id:i:2',
      'use multimon:i:0',
      'redirectclipboard:i:1',
      'redirectprinters:i:0',
      'authentication level:i:2',
      'autoreconnection enabled:i:1',
      `alternate full address:s:${m.ipv4}`,
    ];
    return { filename: `${m.name}.rdp`, content: lines.join('\r\n') + '\r\n', name: m.name, network: node.user?.name || '' };
  }

  async function renameMember(nodeId, newName) {
    const node = await findNode(nodeId);
    const name = normalizeHostname(newName);
    return toMemberDto(await hs.renameNode(node.id, name), magicDomain);
  }

  // ---------- sub-redes ----------

  function siteIdFor(network) {
    if (network.id > MAX_SITE_ID) throw new UserError('Esta rede não pode usar o modo sem conflito (site ID acima de 65535).');
    return network.id;
  }

  function routesResult(node) {
    const approved = (node.approvedRoutes || []).filter((r) => !isExitRoute(r));
    return {
      member: toMemberDto(node, magicDomain),
      commands: routerCommands(approved),
    };
  }

  async function memberRoutes(nodeId) {
    return routesResult(await findNode(nodeId));
  }

  async function addSubnet(nodeId, { cidr, mode = 'via' }) {
    const node = await findNode(nodeId);
    const n = getNetworkByName(node.user?.name);
    if (!n) throw new UserError('A máquina não pertence a uma rede do painel.', 400);
    let parsed;
    try { parsed = parseIPv4Cidr(cidr); } catch (e) { throw new UserError(e.message); }
    const route = mode === 'direct' ? parsed.cidr : toVia(siteIdFor(n), parsed.cidr);

    // Sub-rede direta repetida em outra máquina conflita (o tráfego iria para uma só delas).
    if (mode === 'direct') {
      const all = await hs.listNodes();
      const clash = all.find((x) => String(x.id) !== String(node.id) && (x.approvedRoutes || []).includes(route));
      if (clash) {
        throw new UserError(`A sub-rede ${route} já está aprovada na máquina "${clash.givenName || clash.name}" ` +
          `(rede ${clash.user?.name}). Use o modo sem conflito (4via6).`, 409);
      }
    }
    const approved = [...new Set([...(node.approvedRoutes || []), route])];
    const updated = await hs.setApprovedRoutes(node.id, approved);
    await syncPolicy();
    return { route: describeRoute(route), ...routesResult(updated) };
  }

  async function setRouteApproval(nodeId, route, approve) {
    const node = await findNode(nodeId);
    const current = node.approvedRoutes || [];
    const known = new Set([...current, ...(node.availableRoutes || [])]);
    if (!known.has(route)) throw new UserError('Rota não encontrada nesta máquina.', 404);
    if (isExitRoute(route)) throw new UserError('Saída para a internet não é gerenciada pelo painel.');
    if (approve) {
      // Uma rota 4via6 só vale para a rede dona daquele site ID (senão, uma máquina poderia
      // anunciar a faixa de outra loja e ganhar acesso a ela).
      const via = fromVia(route);
      const owner = getNetworkByName(node.user?.name);
      if (via && (!owner || via.siteId !== owner.id)) {
        throw new UserError(`A rota ${route} pertence ao site ${via.siteId}, que não é o da rede desta máquina.`, 403);
      }
    }
    if (approve && describeRoute(route).mode === 'direct') {
      const clash = (await hs.listNodes()).find((x) => String(x.id) !== String(node.id) && (x.approvedRoutes || []).includes(route));
      if (clash) {
        throw new UserError(`A sub-rede ${route} já está aprovada na máquina "${clash.givenName || clash.name}" ` +
          `(rede ${clash.user?.name}). Peça para a máquina compartilhar no modo sem conflito.`, 409);
      }
    }
    const next = approve ? [...new Set([...current, route])] : current.filter((r) => r !== route);
    const updated = await hs.setApprovedRoutes(node.id, next);
    await syncPolicy();
    return routesResult(updated);
  }

  async function removeMember(nodeId) {
    const node = await findNode(nodeId);
    await hs.deleteNode(node.id);
    if ((node.approvedRoutes || []).length) await syncPolicy();
    return toMemberDto(node, magicDomain);
  }

  /**
   * Revoga a chave de UMA máquina (computador perdido ou roubado): o Headscale expira a chave dela na hora e ela para de
   * conectar. As outras máquinas da rede não mudam nada. O registro fica (nome, IP, histórico) até alguém remover; para
   * voltar, a máquina precisa entrar de novo (convite ou senha da rede).
   */
  async function revokeMember(nodeId) {
    const node = await findNode(nodeId);
    if (isPast(node.expiry)) throw new UserError('A chave desta máquina já está revogada.', 409);
    await hs.expireNode(node.id);
    return { ...toMemberDto(node, magicDomain), expired: true };
  }

  // ---------- limpeza de máquinas antigas ----------

  const DAY_MS = 86400e3;
  const validTime = (iso) => {
    const t = Date.parse(iso || '');
    // o Headscale usa 0001-01-01 para "nunca": não é uma data confiável
    return Number.isNaN(t) || new Date(t).getFullYear() < 2000 ? null : t;
  };

  function parseStaleDays(days) {
    const d = Number(days);
    if (!Number.isInteger(d) || d < 7 || d > 3650) throw new UserError('Informe de 7 a 3650 dias.');
    return d;
  }

  /** Offline há pelo menos N dias (desde o último contato; sem contato, desde que foi criada). Sem data confiável, nunca é antiga. */
  function staleSince(node, days, now) {
    if (node.online) return null;
    const ref = validTime(node.lastSeen) ?? validTime(node.createdAt);
    if (ref === null || now - ref < days * DAY_MS) return null;
    return Math.floor((now - ref) / DAY_MS);
  }

  async function staleNodes(networkId, days, now = Date.now()) {
    const n = getNetwork(networkId);
    if (!n) throw new UserError('Rede não encontrada.', 404);
    days = parseStaleDays(days);
    const out = [];
    for (const node of await hs.listNodes(n.name)) {
      const d = staleSince(node, days, now);
      if (d !== null) out.push({ node, daysOffline: d });
    }
    return out.sort((a, b) => b.daysOffline - a.daysOffline);
  }

  async function staleMembers(networkId, days) {
    const list = await staleNodes(networkId, days);
    return {
      days: Number(days),
      machines: list.map(({ node, daysOffline }) => ({
        ...toMemberDto(node, magicDomain),
        daysOffline,
        servesSubnets: (node.approvedRoutes || []).some((r) => !isExitRoute(r)),
      })),
    };
  }

  /** Remove só as máquinas pedidas que continuam antigas agora (uma que voltou ao ar nesse meio tempo é preservada). */
  async function cleanupStale(networkId, days, ids) {
    if (!Array.isArray(ids) || !ids.length) throw new UserError('Escolha ao menos uma máquina.');
    if (ids.length > 500) throw new UserError('Máquinas demais de uma vez.');
    const stale = new Map((await staleNodes(networkId, days)).map(({ node }) => [String(node.id), node]));
    const removed = [];
    const skipped = [];
    for (const raw of ids) {
      const id = String(raw);
      const node = stale.get(id);
      if (!node) { skipped.push({ id, reason: 'não está mais offline há tanto tempo, ou não é desta rede' }); continue; }
      removed.push(await removeMember(id));
    }
    return { removed: removed.map((m) => ({ id: m.id, name: m.name })), skipped };
  }

  // ---------- convites ----------

  function listInvites(networkId) {
    return db.prepare(`
      SELECT * FROM invites WHERE network_id = ? AND expires_at > datetime('now') AND uses < max_uses
      ORDER BY created_at DESC
    `).all(networkId).map((i) => ({
      id: i.id, code: i.code, maxUses: i.max_uses, uses: i.uses, expiresAt: i.expires_at.replace(' ', 'T') + 'Z', note: i.note,
      accessHours: i.access_hours || 0,
      link: `${publicUrl}/entrar?convite=${i.code}`,
    }));
  }

  /**
   * accessHours > 0: acesso temporário (convite de suporte). Cada máquina que entrar por este convite é removida sozinha
   * depois desse número de horas, contadas da entrada (1 a 168, ou seja, até 7 dias).
   */
  function createInvite(networkId, { hours = 24, maxUses = 1, note = '', accessHours = 0 }) {
    if (!getNetwork(networkId)) throw new UserError('Rede não encontrada.', 404);
    hours = Number(hours); maxUses = Number(maxUses); accessHours = Number(accessHours || 0);
    if (!(hours > 0 && hours <= 24 * 30)) throw new UserError('Validade deve ser entre 1 hora e 30 dias.');
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 500) throw new UserError('Número de usos inválido.');
    if (!Number.isInteger(accessHours) || accessHours < 0 || accessHours > MAX_TEMP_HOURS) {
      throw new UserError(`O acesso temporário deve durar de 1 a ${MAX_TEMP_HOURS} horas (ou 0 para acesso permanente).`);
    }
    const code = randomCode(10);
    db.prepare(`
      INSERT INTO invites (network_id, code, max_uses, expires_at, note, access_hours)
      VALUES (?, ?, ?, datetime('now', ?), ?, ?)
    `).run(networkId, code, maxUses, `+${Math.round(hours * 60)} minutes`, String(note).slice(0, 120), accessHours);
    return listInvites(networkId).find((i) => i.code === code);
  }

  function deleteInvite(networkId, inviteId) {
    db.prepare('DELETE FROM invites WHERE id = ? AND network_id = ?').run(inviteId, networkId);
  }

  function inviteInfo(code) {
    const inv = db.prepare(`
      SELECT i.*, n.display_name FROM invites i JOIN networks n ON n.id = i.network_id
      WHERE i.code = ? AND i.expires_at > datetime('now') AND i.uses < i.max_uses AND n.join_enabled = 1
    `).get(String(code || '').toUpperCase().trim());
    return inv ? { network: inv.display_name, accessHours: inv.access_hours || 0 } : null;
  }

  // ---------- chave direta (instalação em massa / servidores) ----------

  async function createDirectKey(networkId, { hours = 24, reusable = false }) {
    const n = getNetwork(networkId);
    if (!n) throw new UserError('Rede não encontrada.', 404);
    hours = Number(hours);
    if (!(hours > 0 && hours <= 24 * 90)) throw new UserError('Validade deve ser entre 1 hora e 90 dias.');
    const key = await hs.createPreAuthKey({
      userId: n.hs_user_id, reusable: !!reusable, expiresAt: new Date(Date.now() + hours * 3600e3),
    });
    return { key: key.key, expiresAt: key.expiration, reusable: !!reusable, commands: joinCommands(key.key, null) };
  }

  /**
   * Chaves de instalação ativas da rede. O Headscale não diz qual chave foi criada pelo painel para a entrada de
   * uma máquina (uso único, 30 minutos) e qual é uma chave "em massa": as de entrada duram só 30 minutos e são
   * descartadas aqui. O valor da chave nunca é listado (só o Headscale a vê, na criação).
   */
  async function listDirectKeys(networkId, now = Date.now()) {
    const n = getNetwork(networkId);
    if (!n) throw new UserError('Rede não encontrada.', 404);
    const out = [];
    for (const k of await hs.listPreAuthKeys()) {
      if (k.user?.name !== n.name) continue;
      const exp = Date.parse(k.expiration || '');
      const created = Date.parse(k.createdAt || '');
      if (Number.isNaN(exp) || exp <= now) continue;                 // expirada ou revogada
      if (!k.reusable && k.used) continue;                           // de uso único e já usada
      if (!k.reusable && !Number.isNaN(created) && exp - created <= 31 * 60e3) continue; // chave de entrada automática
      out.push({
        id: String(k.id), reusable: !!k.reusable, used: !!k.used,
        createdAt: k.createdAt || null, expiresAt: k.expiration,
      });
    }
    return out.sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
  }

  /** Revoga (expira na hora) uma chave da rede. Só chaves desta rede: o id de outra rede dá 404. */
  async function revokeDirectKey(networkId, keyId) {
    const n = getNetwork(networkId);
    if (!n) throw new UserError('Rede não encontrada.', 404);
    const key = (await hs.listPreAuthKeys()).find((k) => String(k.id) === String(keyId) && k.user?.name === n.name);
    if (!key) throw new UserError('Chave não encontrada nesta rede.', 404);
    await hs.expirePreAuthKey(key.id);
    return { id: String(key.id), reusable: !!key.reusable };
  }

  // ---------- entrada na rede (página pública e script do Windows) ----------

  function joinCommands(authKey, hostname) {
    const h = hostname ? ` --hostname=${hostname}` : '';
    return {
      windows: `& "C:\\Program Files\\Tailscale\\tailscale.exe" up --login-server=${loginServer} --authkey=${authKey}${h} --unattended --accept-dns=true --accept-routes=true --force-reauth --reset`,
      linux: `sudo tailscale up --login-server=${loginServer} --authkey=${authKey}${h} --accept-dns=true --accept-routes=true --force-reauth --reset`,
      mac: `tailscale up --login-server=${loginServer} --authkey=${authKey}${h} --accept-routes=true --force-reauth --reset`,
    };
  }

  async function checkCapacity(n, host) {
    const nodes = await hs.listNodes(n.name);
    const already = nodes.some((x) => (x.givenName || x.name) === host || x.name === host);
    if (!already && nodes.length >= n.max_members) {
      throw new UserError(`A rede atingiu o limite de ${n.max_members} membros.`, 403);
    }
    return already;
  }

  async function issueJoin(n, host) {
    return (await issueJoinKey(n, host)).result;
  }

  /** Emite a chave de entrada; devolve também o id da chave no Headscale (para o acesso temporário achar a máquina depois). */
  async function issueJoinKey(n, host) {
    const already = await checkCapacity(n, host);
    // Chave de uso único, válida por 30 minutos.
    const key = await hs.createPreAuthKey({
      userId: n.hs_user_id, reusable: false, expiresAt: new Date(Date.now() + 30 * 60e3),
    });
    return { keyId: String(key.id || ''), result: {
      network: n.display_name,
      networkName: n.name,
      siteId: n.id,
      hostname: host,
      fqdn: `${host}.${magicDomain}`,
      loginServer,
      authKey: key.key,
      expiresAt: key.expiration,
      commands: joinCommands(key.key, host),
      replacesExisting: already,
    } };
  }

  const sha256 = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

  /** Convite ou nome e senha da rede: devolve a rede e o convite (se foi por convite). Lança 403 se não confere. */
  function resolveAccess({ network, password, invite }) {
    let n;
    let inv;
    if (invite) {
      inv = db.prepare(`
        SELECT * FROM invites WHERE code = ? AND expires_at > datetime('now') AND uses < max_uses
      `).get(String(invite).toUpperCase().trim());
      if (!inv) throw new UserError('Convite inválido ou expirado.', 403);
      n = getNetwork(inv.network_id);
    } else {
      n = getNetworkByName(String(network || '').trim().toLowerCase());
      if (!n || !verifyPassword(String(password || ''), n.password_hash)) {
        throw new UserError('Rede ou senha incorreta.', 403, 'wrong_password');
      }
    }
    if (!n || !n.join_enabled) throw new UserError('Esta rede não está aceitando novos membros.', 403);
    return { n, inv };
  }

  async function join({ network, password, invite, hostname, ip = '' }) {
    const host = normalizeHostname(hostname);
    const { n, inv } = resolveAccess({ network, password, invite });

    // Convites já são uma autorização do administrador; a senha da rede, com aprovação ativa, não é.
    if (n.require_approval && !inv) {
      await checkCapacity(n, host);
      const token = crypto.randomBytes(24).toString('base64url');
      const info = db.prepare(`
        INSERT INTO join_requests (network_id, token_hash, hostname, ip) VALUES (?, ?, ?, ?)
      `).run(n.id, sha256(token), host, String(ip).slice(0, 64));
      return {
        pending: true,
        requestId: Number(info.lastInsertRowid),
        networkId: n.id,
        token,
        network: n.display_name,
        networkName: n.name,
        hostname: host,
        message: 'Pedido enviado. Aguarde o administrador aprovar a entrada desta máquina.',
      };
    }

    const { result, keyId } = await issueJoinKey(n, host);
    if (inv) db.prepare('UPDATE invites SET uses = uses + 1 WHERE id = ?').run(inv.id);
    if (inv && inv.access_hours > 0) {
      result.accessUntil = startTempAccess(n, inv, { keyId, hostname: host });
    }
    return result;
  }

  // ---------- entrar pelo celular (app oficial do Tailscale + este servidor) ----------

  /** Registra no Headscale o celular que mostrou o código `authId`. Traduz os erros do Headscale. */
  async function registerPhone(n, authId) {
    let node;
    try {
      node = await hs.authRegister(n.name, authId);
    } catch (e) {
      const msg = String(e && e.message || '');
      if (/registration cache/i.test(msg)) {
        throw new UserError('Esse código do celular não existe mais ou expirou. No celular, volte ao app do Tailscale e tente entrar de novo para gerar outro código.', 410);
      }
      if (/invalid (prefix|length)/i.test(msg)) throw new UserError('Código do celular inválido. Copie o código inteiro, que começa com "hskey-authreq-".', 400);
      throw e;
    }
    const name = (node && (node.givenName || node.name)) || '';
    const ip = ((node && node.ipAddresses) || []).find((x) => x.includes('.')) || '';
    const out = { phone: true, network: n.display_name, networkName: n.name, hostname: name, ip };
    Object.defineProperty(out, 'nodeId', { value: node && node.id ? String(node.id) : null, enumerable: false });
    return out;
  }

  /**
   * Entrada de um celular: o app oficial do Tailscale, apontado para este servidor, mostra um código (hskey-authreq-...) numa página do
   * Headscale. Quem tem a senha da rede (ou um convite) informa o código aqui e o painel registra o celular na rede, no lugar do
   * administrador rodar `headscale auth register`. Redes com aprovação ficam pendentes até o administrador aprovar (o código vale poucos minutos).
   */
  async function joinPhone({ network, password, invite, authId, ip = '' }) {
    const id = extractAuthId(authId);
    if (!id) throw new UserError('Código do celular inválido. Ele começa com "hskey-authreq-".', 400);
    const { n, inv } = resolveAccess({ network, password, invite });
    const nodes = await hs.listNodes(n.name);
    if (nodes.length >= n.max_members) throw new UserError(`A rede atingiu o limite de ${n.max_members} membros.`, 403);

    if (n.require_approval && !inv) {
      const token = crypto.randomBytes(24).toString('base64url');
      const label = `celular-${sha256(id).slice(0, 4)}`;
      const info = db.prepare(`
        INSERT INTO join_requests (network_id, token_hash, hostname, ip, auth_id) VALUES (?, ?, ?, ?, ?)
      `).run(n.id, sha256(token), label, String(ip).slice(0, 64), id);
      return {
        pending: true, phone: true, requestId: Number(info.lastInsertRowid), networkId: n.id, token,
        network: n.display_name, networkName: n.name, hostname: label,
        message: 'Pedido enviado. Aguarde o administrador aprovar a entrada deste celular (o código vale poucos minutos).',
      };
    }
    const result = await registerPhone(n, id);
    if (inv) db.prepare('UPDATE invites SET uses = uses + 1 WHERE id = ?').run(inv.id);
    if (inv && inv.access_hours > 0) {
      result.accessUntil = startTempAccess(n, inv, { nodeId: result.nodeId, hostname: result.hostname });
    }
    return result;
  }

  // ---------- acesso temporário (convite de suporte que expira sozinho) ----------

  /** Registra a entrada por um convite temporário. Devolve até quando vale (ISO). */
  function startTempAccess(n, inv, { keyId = '', nodeId = null, hostname = '' }) {
    const until = new Date(Date.now() + inv.access_hours * 3600e3);
    db.prepare(`INSERT INTO temp_access (network_id, invite_id, key_id, hostname, node_id, node_name, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(n.id, inv.id, String(keyId || ''), String(hostname || ''), nodeId, nodeId ? String(hostname || '') : '',
      until.toISOString().replace('T', ' ').slice(0, 19));
    return until.toISOString().replace(/\.\d{3}Z$/, 'Z');
  }

  /**
   * Liga cada acesso temporário aberto à máquina que entrou com ele: pela chave usada (o Headscale informa a chave de cada máquina)
   * ou, se não der, pela máquina com o mesmo nome, na mesma rede, criada depois do convite ser usado. Devolve id da máquina -> linha.
   */
  function matchTempAccess(nodes) {
    const rows = db.prepare('SELECT t.*, n.name AS net_name FROM temp_access t JOIN networks n ON n.id = t.network_id WHERE t.ended_at IS NULL').all();
    const out = new Map();
    const setNode = db.prepare('UPDATE temp_access SET node_id = ?, node_name = ? WHERE id = ?');
    for (const r of rows) {
      if (!r.node_id) {
        const since = Date.parse(r.created_at.replace(' ', 'T') + 'Z') - 120e3;
        const byKey = r.key_id ? nodes.find((x) => x.preAuthKey && String(x.preAuthKey.id) === r.key_id) : null;
        const byName = byKey ? null : nodes.find((x) => x.user?.name === r.net_name && (x.name === r.hostname || x.givenName === r.hostname)
          && Date.parse(x.createdAt || x.lastSeen || '') >= since);
        const node = byKey || byName;
        if (!node) continue;
        r.node_id = String(node.id);
        r.node_name = node.givenName || node.name || '';
        setNode.run(r.node_id, r.node_name, r.id);
      }
      out.set(r.node_id, r);
    }
    return out;
  }

  const sqlNow = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
  const endTemp = (id, reason, by = '') => db.prepare(`UPDATE temp_access SET ended_at = datetime('now'), ended_reason = ?, ended_by = ?
    WHERE id = ? AND ended_at IS NULL`).run(reason, by, id).changes === 1;

  /**
   * Remove as máquinas cujo acesso temporário venceu. Roda a cada minuto (com ou sem Telegram). Devolve o que foi encerrado,
   * para avisar: { name, network, reason } com reason 'expirou', 'removida' (alguém já tinha removido) ou 'nao_entrou'.
   */
  async function sweepTempAccess(now = Date.now()) {
    const nodes = await hs.listNodes();
    const byId = new Map(nodes.map((x) => [String(x.id), x]));
    matchTempAccess(nodes);
    const rows = db.prepare(`SELECT t.*, n.display_name FROM temp_access t JOIN networks n ON n.id = t.network_id
      WHERE t.ended_at IS NULL`).all();
    const ended = [];
    let routesChanged = false;
    for (const r of rows) {
      const due = r.expires_at <= sqlNow(now);
      const node = r.node_id ? byId.get(r.node_id) : null;
      if (r.node_id && !node) {
        if (endTemp(r.id, 'removida')) ended.push({ name: r.node_name || r.hostname, network: r.display_name, reason: 'removida' });
        continue;
      }
      if (!due) continue;
      if (node) {
        await hs.deleteNode(node.id);
        if ((node.approvedRoutes || []).length) routesChanged = true;
        if (endTemp(r.id, 'expirou')) ended.push({ name: node.givenName || node.name, network: r.display_name, reason: 'expirou' });
      } else if (endTemp(r.id, 'nao_entrou')) {
        // a chave de entrada vale 30 minutos e o acesso pelo menos 1 hora: vencido sem máquina, ninguém usou a chave
        ended.push({ name: r.hostname, network: r.display_name, reason: 'nao_entrou' });
      }
    }
    if (routesChanged) await syncPolicy();
    db.prepare("DELETE FROM temp_access WHERE ended_at IS NOT NULL AND ended_at < datetime('now', '-180 days')").run();
    return ended;
  }

  /** Encerra agora o acesso temporário de uma máquina (remove a máquina). */
  async function endTempAccess(nodeId, actor) {
    const node = await findNode(nodeId);
    const row = matchTempAccess([node]).get(String(node.id));
    if (!row) throw new UserError('Esta máquina não tem acesso temporário.', 404);
    await hs.deleteNode(node.id);
    if ((node.approvedRoutes || []).length) await syncPolicy();
    endTemp(row.id, 'encerrado', actor);
    return toMemberDto(node, magicDomain);
  }

  /** Muda o fim do acesso temporário para daqui a `hours` horas (1 a 168). */
  async function extendTempAccess(nodeId, hours) {
    const h = Number(hours);
    if (!Number.isInteger(h) || h < 1 || h > MAX_TEMP_HOURS) throw new UserError(`Informe de 1 a ${MAX_TEMP_HOURS} horas.`);
    const node = await findNode(nodeId);
    const row = matchTempAccess([node]).get(String(node.id));
    if (!row) throw new UserError('Esta máquina não tem acesso temporário.', 404);
    const until = new Date(Date.now() + h * 3600e3);
    db.prepare('UPDATE temp_access SET expires_at = ? WHERE id = ?').run(sqlNow(until.getTime()), row.id);
    return { ...toMemberDto(node, magicDomain), tempUntil: until.toISOString().replace(/\.\d{3}Z$/, 'Z') };
  }

  /** Consulta de um pedido de entrada pelo cliente. Quando aprovado, entrega a chave uma única vez. */
  async function joinRequestStatus(id, token) {
    const r = db.prepare(`SELECT *, created_at < datetime('now', '-1 day') AS expired FROM join_requests WHERE id = ?`).get(Number(id));
    if (!r || !token || !safeEqualStrings(sha256(token), r.token_hash)) throw new UserError('Pedido não encontrado.', 404);
    if (r.status === 'rejected') throw new UserError('O administrador recusou a entrada desta máquina.', 403);
    if (r.status === 'used') throw new UserError('Este pedido já foi usado. Peça para entrar de novo.', 410);
    if (r.expired) throw new UserError('O pedido expirou. Peça para entrar de novo.', 410);
    if (r.status === 'pending') return { pending: true, status: 'pending' };

    const n = getNetwork(r.network_id);
    if (!n) throw new UserError('A rede não existe mais.', 410);
    // Marca como usado antes de emitir, para não entregar duas chaves em consultas simultâneas.
    const upd = db.prepare(`UPDATE join_requests SET status = 'used' WHERE id = ? AND status = 'approved'`).run(r.id);
    if (upd.changes !== 1) throw new UserError('Este pedido já foi usado. Peça para entrar de novo.', 410);
    try {
      // pedido de celular: registra o código no Headscale (não há chave para entregar)
      if (r.auth_id) return await registerPhone(n, r.auth_id);
      return await issueJoin(n, r.hostname);
    } catch (e) {
      // código expirado ou inválido não adianta tentar de novo: o pedido fica gasto. Falha do Headscale (fora do ar): pode tentar de novo.
      if (e instanceof UserError) throw e;
      db.prepare(`UPDATE join_requests SET status = 'approved' WHERE id = ?`).run(r.id);
      throw e;
    }
  }

  function listJoinRequests(networkId) {
    return db.prepare(`
      SELECT id, hostname, ip, created_at FROM join_requests
      WHERE network_id = ? AND status = 'pending' AND created_at > datetime('now', '-1 day')
      ORDER BY created_at
    `).all(networkId).map((r) => ({ id: r.id, hostname: r.hostname, ip: r.ip, createdAt: r.created_at.replace(' ', 'T') + 'Z' }));
  }

  function decideJoinRequest(networkId, requestId, approve, actor) {
    const r = db.prepare(`SELECT * FROM join_requests WHERE id = ? AND network_id = ?`).get(requestId, networkId);
    if (!r || r.status !== 'pending') throw new UserError('Pedido não encontrado ou já decidido.', 404);
    // pedidos expiram em 24 horas (a lista do painel já os esconde; o Telegram pode mostrar um botão antigo)
    if (db.prepare(`SELECT created_at < datetime('now', '-1 day') AS expired FROM join_requests WHERE id = ?`).get(r.id).expired) {
      throw new UserError('Este pedido expirou. A máquina precisa pedir de novo.', 410);
    }
    db.prepare(`UPDATE join_requests SET status = ?, decided_at = datetime('now'), decided_by = ? WHERE id = ?`)
      .run(approve ? 'approved' : 'rejected', actor, r.id);
    db.prepare(`DELETE FROM join_requests WHERE created_at < datetime('now', '-7 days')`).run();
    return { id: r.id, hostname: r.hostname, approved: !!approve };
  }

  return {
    startupSync, syncPolicy, overview, findNode, createNetwork, updateNetwork, deleteNetwork, listLinks, createLinks, deleteLink, accessMap,
    members, recordAppVersion, renameMember, removeMember, revokeMember, sweepTempAccess, endTempAccess, extendTempAccess, staleMembers, cleanupStale, rdpFile, searchMachines, memberRoutes, addSubnet, setRouteApproval, listInvites, createInvite, deleteInvite, inviteInfo,
    createDirectKey, listDirectKeys, revokeDirectKey, join, joinPhone, joinRequestStatus, listJoinRequests, decideJoinRequest,
    getPolicyPreview: async () => { const nodesNow = await hs.listNodes(); const nets = allNetworks(); return policyToString(buildPolicy(nets, routesFromNodes(nodesNow), linkPairs(nodesNow), closedNetworks(nets), extraGrants(nodesNow))); },
    setExtraGrants, sweepSchedules, isNetworkClosed, openNetwork, closeNetworkOverride,
  };
}

// Inventário das máquinas e Wake-on-LAN.
//
//  - Inventário: o app Windows informa sistema, processador, memória, discos, placas de rede (com o endereço MAC) e programas
//    instalados. É AUTODECLARADO (qualquer um que saiba o IP de uma máquina na VPN poderia mandar): serve só para exibir e
//    para saber o MAC usado no Wake-on-LAN, nunca para decidir acesso.
//  - Wake-on-LAN: alguém da equipe pede para ligar uma máquina desligada. O pedido fica valendo alguns minutos e todo app
//    RGConnect ligado na mesma rede, quando consulta o painel, recebe o MAC e manda o "pacote mágico" na rede local dele.
//    O pedido não é "consumido" por quem consulta: assim quem fingir ser uma máquina não consegue impedir que as outras o recebam.

import { sqlTime, isoTime } from './sessions-log.js';

const MAX_STR = 120;
const MAX_DISKS = 26;
const MAX_NICS = 12;
const MAX_PROGRAMS = 400;
const INVENTORY_MAX_AGE_MS = 30 * 86400e3;   // inventário mais velho que isso some da tela
export const WAKE_MINUTES = 3;
const RELAY_MAX_AGE_MS = 48 * 3600e3;        // máquina que informou o app nas últimas 48 h conta como "tem o app"
const MAC_RE = /^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/;
const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const LOW_DISK = 0.10;
const MAX_CERTS = 20;
const THUMB_RE = /^[0-9A-F]{40}$/;
export const CERT_WARN_DAYS = 30;              // certificado digital: avisa a partir de 30 dias antes de vencer
const DAY = 86400e3;

const str = (v, max = MAX_STR) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
const int = (v, max) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n >= 0 && n <= max ? n : null; };

/** MAC no formato AA:BB:CC:DD:EE:FF; recusa zerado, todo F e multicast (não são placas de verdade). */
export function normalizeMac(raw) {
  const hex = String(raw || '').toUpperCase().replace(/[^0-9A-F]/g, '');
  if (hex.length !== 12) return null;
  const mac = hex.match(/../g).join(':');
  if (!MAC_RE.test(mac) || /^(00:){5}00$/.test(mac) || /^(FF:){5}FF$/.test(mac)) return null;
  if (parseInt(hex.slice(0, 2), 16) & 1) return null;   // bit de multicast
  return mac;
}

/** Limpa o que o app mandou: só campos conhecidos, tamanhos limitados. Devolve null se não sobra nada útil. */
export function cleanInventory(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {
    os: str(raw.os), osBuild: str(raw.osBuild, 40), cpu: str(raw.cpu), cores: int(raw.cores, 1024),
    ramMb: int(raw.ramMb, 16 * 1024 * 1024), manufacturer: str(raw.manufacturer), model: str(raw.model),
    disks: [], nics: [], programs: [],
  };
  for (const d of Array.isArray(raw.disks) ? raw.disks.slice(0, MAX_DISKS) : []) {
    const totalMb = int(d?.totalMb, 1e9); const freeMb = int(d?.freeMb, 1e9);
    if (totalMb === null || freeMb === null || totalMb === 0 || freeMb > totalMb) continue;
    out.disks.push({ name: str(d.name, 20), totalMb, freeMb });
  }
  const macs = new Set();
  for (const n of Array.isArray(raw.nics) ? raw.nics.slice(0, MAX_NICS) : []) {
    const mac = normalizeMac(n?.mac);
    if (!mac || macs.has(mac)) continue;
    macs.add(mac);
    const lanIp = IPV4_RE.test(String(n.lanIp || '')) ? String(n.lanIp) : '';
    out.nics.push({ mac, lanIp, name: str(n.name, 80), wireless: !!n.wireless });
  }
  const seen = new Set();
  for (const p of Array.isArray(raw.programs) ? raw.programs.slice(0, MAX_PROGRAMS * 2) : []) {
    const name = str(p?.name);
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    out.programs.push({ name, version: str(p.version, 40) });
    if (out.programs.length >= MAX_PROGRAMS) break;
  }
  out.programs.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  // certificados digitais ICP-Brasil (A1) instalados no Windows: nome, CNPJ/CPF, validade e a impressão digital (app 1.12+)
  out.certs = [];
  const thumbs = new Set();
  for (const c of Array.isArray(raw.certs) ? raw.certs.slice(0, MAX_CERTS * 2) : []) {
    const thumb = String(c?.thumb || '').toUpperCase().replace(/[^0-9A-F]/g, '');
    const notAfter = Date.parse(String(c?.notAfter || ''));
    if (!THUMB_RE.test(thumb) || thumbs.has(thumb) || !Number.isFinite(notAfter)) continue;
    thumbs.add(thumb);
    const doc = String(c.doc || '').replace(/\D/g, '');
    out.certs.push({ name: str(c.name) || 'certificado sem nome', doc: doc.length === 14 || doc.length === 11 ? doc : '', notAfter: new Date(notAfter).toISOString(), thumb });
    if (out.certs.length >= MAX_CERTS) break;
  }
  out.certs.sort((a, b) => a.notAfter.localeCompare(b.notAfter));
  const empty = !out.os && !out.cpu && !out.disks.length && !out.nics.length && !out.programs.length && !out.certs.length;
  return empty ? null : out;
}

/** Dias inteiros até o certificado vencer (negativo = já venceu). */
export const certDays = (notAfterIso, t = Date.now()) => Math.floor((Date.parse(notAfterIso) - t) / DAY);

/** Certificados que vencem em até 30 dias (ou já venceram), do mais próximo para o mais distante. */
export function expiringCerts(inv, t = Date.now()) {
  return (inv?.certs || []).map((c) => ({ ...c, days: certDays(c.notAfter, t) })).filter((c) => c.days <= CERT_WARN_DAYS);
}

/** Resumo para a lista de máquinas: o que cabe num selo. */
export function inventorySummary(inv, reportedAt, t = Date.now()) {
  if (!inv) return null;
  const lowDisks = inv.disks.filter((d) => d.freeMb / d.totalMb < LOW_DISK).map((d) => d.name);
  return {
    os: inv.os, ramMb: inv.ramMb, lowDisks, programCount: inv.programs.length,
    canWake: inv.nics.some((n) => !n.wireless), hasMac: inv.nics.length > 0, reportedAt,
    certCount: (inv.certs || []).length,
    certsExpiring: expiringCerts(inv, t).map((c) => ({ name: c.name, days: c.days, notAfter: c.notAfter })),
  };
}

export function createInventory({ db, hs, now = () => Date.now() }) {
  const getRow = (ip) => (ip ? db.prepare('SELECT data, reported_at FROM app_inventory WHERE ip = ?').get(String(ip)) : null);
  const parse = (row) => {
    if (!row) return null;
    if (now() - Date.parse(isoTime(row.reported_at)) > INVENTORY_MAX_AGE_MS) return null;
    try { return cleanInventory(JSON.parse(row.data)); } catch { return null; }
  };
  const nodeName = (n) => n.givenName || n.name;

  /** O app informa o inventário. IP que não é de nenhuma máquina conhecida é ignorado (a resposta é a mesma). */
  async function record(ip, raw) {
    const inv = cleanInventory(raw);
    if (!inv || !IPV4_RE.test(String(ip || ''))) return false;
    const nodes = await hs.listNodes();
    if (!nodes.some((x) => (x.ipAddresses || []).includes(String(ip)))) return false;
    db.prepare(`INSERT INTO app_inventory (ip, data, reported_at) VALUES (?, ?, ?)
      ON CONFLICT(ip) DO UPDATE SET data = excluded.data, reported_at = excluded.reported_at`)
      .run(String(ip), JSON.stringify(inv), sqlTime(now()));
    db.prepare('DELETE FROM app_inventory WHERE reported_at < ?').run(sqlTime(now() - INVENTORY_MAX_AGE_MS));
    return true;
  }

  function forIp(ip) {
    const row = getRow(ip);
    const inv = parse(row);
    return inv ? { ...inv, reportedAt: isoTime(row.reported_at) } : null;
  }

  function summaryForIp(ip) {
    const row = getRow(ip);
    return inventorySummary(parse(row), row ? isoTime(row.reported_at) : null);
  }

  /** Máquinas online da rede que têm o app (informaram nas últimas 48 h): são elas que mandam o pacote mágico. */
  function relaysOf(nodes, network, exceptId) {
    const since = sqlTime(now() - RELAY_MAX_AGE_MS);
    return nodes.filter((x) => x.user?.name === network && x.online && String(x.id) !== String(exceptId)
      && (x.ipAddresses || []).some((ip) => db.prepare('SELECT 1 FROM app_versions WHERE ip = ? AND reported_at >= ?').get(ip, since)));
  }

  /** Pede para ligar uma máquina. Devolve quantas máquinas da rede vão mandar o pacote. */
  async function wake(node, actor) {
    const network = node.user?.name || '';
    if (node.online) throw Object.assign(new Error('A máquina já está online.'), { status: 409 });
    const ipv4 = (node.ipAddresses || []).find((ip) => IPV4_RE.test(ip));
    const inv = parse(getRow(ipv4));
    const macs = inv ? inv.nics.map((n) => n.mac) : [];
    if (!macs.length) {
      throw Object.assign(new Error('O painel ainda não sabe o endereço da placa de rede desta máquina. Ele chega pelo app RGConnect 1.6 ou mais novo, com a máquina ligada.'), { status: 400 });
    }
    const relays = relaysOf(await hs.listNodes(), network, node.id);
    if (!relays.length) {
      throw Object.assign(new Error('Nenhuma outra máquina desta rede com o app RGConnect está ligada agora para mandar o sinal na rede local.'), { status: 409 });
    }
    db.prepare(`INSERT INTO wake_requests (network, node_id, node_name, macs, created_by, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(network, String(node.id), nodeName(node), JSON.stringify(macs), actor,
      sqlTime(now()), sqlTime(now() + WAKE_MINUTES * 60e3));
    db.prepare('DELETE FROM wake_requests WHERE expires_at < ?').run(sqlTime(now() - 86400e3));
    return { relays: relays.map(nodeName), macs, minutes: WAKE_MINUTES };
  }

  /**
   * O app de uma máquina pergunta se há algo para acordar. Só responde se o IP for de uma máquina online e com o app; a lista
   * vem dos pedidos ainda válidos da mesma rede (menos os dela mesma).
   */
  async function ordersFor(ip) {
    if (!IPV4_RE.test(String(ip || ''))) return [];
    const nodes = await hs.listNodes();
    const self = nodes.find((x) => x.online && (x.ipAddresses || []).includes(String(ip)));
    if (!self) return [];
    const rows = db.prepare('SELECT id, node_id, macs FROM wake_requests WHERE network = ? AND expires_at > ? AND node_id <> ? ORDER BY id')
      .all(self.user?.name || '', sqlTime(now()), String(self.id));
    return rows.map((r) => {
      let macs = [];
      try { macs = JSON.parse(r.macs).map(normalizeMac).filter(Boolean); } catch { macs = []; }
      return { id: r.id, macs };
    }).filter((r) => r.macs.length);
  }

  return { record, forIp, summaryForIp, wake, ordersFor };
}

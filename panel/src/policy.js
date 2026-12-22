// Gera a política de acesso do Headscale a partir das redes do painel.
//
// Regras:
//  - Máquinas de uma rede só enxergam máquinas da mesma rede e as sub-redes
//    (rotas aprovadas) anunciadas por máquinas dessa rede.
//  - Redes marcadas como "suporte" (técnicos) podem iniciar conexões para
//    qualquer máquina e qualquer sub-rede de qualquer rede. As outras redes não
//    iniciam conexões para a rede de suporte (a resposta das conexões abertas pelo
//    técnico passa normalmente, porque o filtro é com estado).
//  - Ligações entre redes: a rede "de" inicia conexões para a rede "para" (e para as sub-redes
//    dela), só nesse sentido. Nos dois sentidos são duas ligações. Uma ligação pode valer só para
//    algumas máquinas da rede de origem (srcIps): só essas iniciam conexões e só elas aparecem na
//    rede alcançada (o Headscale só mostra uma máquina a quem pode falar com ela ou ouvi-la).
//  - Regras por porta: uma rede pode liberar só algumas portas (allowed_ports, ex.: "3389,5432,udp:53"). Valem para o que chega
//    às máquinas e sub-redes dela vindo da própria rede e das ligações. A rede de suporte continua alcançando todas as portas,
//    e o ping (ICMP) continua liberado, para o "está no ar?" de sempre funcionar.
//  - Saída para a internet (exit node, "navegar pela internet de uma loja"): as rotas 0.0.0.0/0 e ::/0 aprovadas numa máquina
//    de loja nunca entram nas regras das lojas (isExitRoute). Só a rede de suporte, que alcança "*", usa essa saída.
//  - Horário de acesso (schedule.js): fora do horário, a rede fica em `closed`. Ninguém de fora alcança as máquinas e as sub-redes
//    dela: a rede de suporte passa a ter a lista das redes abertas (mais "autogroup:internet", para a saída pela internet de outra
//    loja continuar valendo) no lugar de "*", e as ligações para ela não entram. Dentro da loja nada muda.
//  - Sem redes cadastradas, nada se comunica.

import { isExitRoute, fromVia } from './routes.js';

const PORT_ITEM_RE = /^(?:(tcp|udp):)?(\d{1,5})(?:-(\d{1,5}))?$/;
export const MAX_PORT_RULES = 30;

/**
 * Lê a lista de portas digitada no painel ("3389, 5432 tcp:8000-8010 udp:53") e devolve o texto guardado no banco,
 * já validado e em ordem ("" = todas as portas). Lança Error com a mensagem para a tela quando algo está errado.
 */
export function normalizePorts(input) {
  const raw = Array.isArray(input) ? input.join(',') : String(input ?? '');
  const items = raw.toLowerCase().split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
  if (items.length === 1 && (items[0] === '*' || items[0] === 'todas')) return '';
  const out = new Map();
  for (const it of items) {
    const m = PORT_ITEM_RE.exec(it);
    if (!m) throw new Error(`Porta inválida: "${it}". Use números (3389), faixas (8000-8010) ou tcp:/udp: na frente (udp:53).`);
    const lo = Number(m[2]);
    const hi = m[3] === undefined ? lo : Number(m[3]);
    if (lo < 1 || hi > 65535 || lo > hi) throw new Error(`Porta fora do intervalo 1 a 65535: "${it}".`);
    const spec = `${m[1] ? `${m[1]}:` : ''}${lo === hi ? lo : `${lo}-${hi}`}`;
    out.set(spec, { spec, lo, proto: m[1] || '' });
  }
  if (out.size > MAX_PORT_RULES) throw new Error(`No máximo ${MAX_PORT_RULES} portas ou faixas por rede.`);
  return [...out.values()].sort((a, b) => a.lo - b.lo || a.proto.localeCompare(b.proto)).map((x) => x.spec).join(',');
}

/** Portas da rede como lista para a tela ([] = todas). */
export function portList(n) {
  return n && n.allowed_ports ? String(n.allowed_ports).split(',').filter(Boolean) : [];
}

// O campo "ip" das regras: todas as portas, ou as liberadas mais o ping.
function ipsFor(n) {
  const ports = portList(n);
  return ports.length ? [...ports, 'icmp:*'] : ['*'];
}

/**
 * @param networks lista de redes (name, is_support, allowed_ports)
 * @param routesByNetwork { [nomeDaRede]: string[] } rotas aprovadas das máquinas de cada rede
 * @param links ligações entre redes: [{ from, to, srcIps? }] (a rede "from" inicia conexões para "to";
 *   com srcIps, só as máquinas com esses IPs; lista vazia = ninguém)
 * @param closed nomes das redes fora do horário de acesso (Set ou lista); a rede de suporte nunca fica fechada
 * @param extra regras estreitas prontas, acrescentadas no fim (ex.: backup do banco da loja: um IP alcança só o VPS, só numa porta)
 */
export function buildPolicy(networks, routesByNetwork = {}, links = [], closed = [], extra = []) {
  const shut = new Set([...closed].filter((name) => networks.some((n) => n.name === name && !n.is_support)));
  const grants = [];
  const byName = new Map(networks.map((n) => [n.name, n]));
  const routesOf = (n) => {
    // Rota 4via6 só vale na rede dona do site ID (o ID do site é o ID da rede).
    const ownRoute = (r) => { const v = fromVia(r); return !v || v.siteId === n.id; };
    return [...new Set((routesByNetwork[n.name] || []).filter((r) => !isExitRoute(r) && ownRoute(r)))].sort();
  };
  for (const n of networks) {
    grants.push({ src: [`${n.name}@`], dst: [`${n.name}@`, ...routesOf(n)], ip: ipsFor(n) });
  }
  // rede de suporte: tudo, ou, com alguma loja fora do horário, só as redes abertas (e a internet pelas saídas liberadas)
  const supportDst = shut.size
    ? [...networks.filter((n) => !shut.has(n.name)).flatMap((n) => [`${n.name}@`, ...routesOf(n)]), 'autogroup:internet']
    : ['*'];
  for (const n of networks.filter((x) => x.is_support)) {
    grants.push({ src: [`${n.name}@`], dst: [...new Set(supportDst)], ip: ['*'] });
  }
  const seen = new Set();
  for (const l of links) {
    const from = byName.get(l.from);
    const to = byName.get(l.to);
    // ligação com rede que não existe, consigo mesma, repetida ou de rede de suporte (já alcança tudo): ignorada
    if (!from || !to || from === to || from.is_support || seen.has(`${l.from}>${l.to}`)) continue;
    if (shut.has(to.name)) continue;   // rede fora do horário: ninguém de fora alcança
    if (l.srcIps && !l.srcIps.length) continue;
    seen.add(`${l.from}>${l.to}`);
    const src = l.srcIps ? [...new Set(l.srcIps)].sort() : [`${from.name}@`];
    grants.push({ src, dst: [`${to.name}@`, ...routesOf(to)], ip: ipsFor(to) });
  }
  // sem redes cadastradas, nada se comunica (nem as regras extras)
  if (networks.length) for (const g of extra) if (g && g.src?.length && g.dst?.length && g.ip?.length) grants.push(g);
  return { grants };
}

/** Agrupa as rotas aprovadas por rede a partir da lista de máquinas do Headscale. */
export function routesFromNodes(nodes) {
  const out = {};
  for (const node of nodes) {
    const net = node.user?.name;
    if (!net) continue;
    for (const r of node.approvedRoutes || []) (out[net] ||= []).push(r);
  }
  return out;
}

export function policyToString(policy) {
  return JSON.stringify(policy, null, 2);
}

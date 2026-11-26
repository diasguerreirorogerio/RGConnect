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
//  - Sem redes cadastradas, nada se comunica.

import { isExitRoute, fromVia } from './routes.js';

/**
 * @param networks lista de redes (name, is_support)
 * @param routesByNetwork { [nomeDaRede]: string[] } rotas aprovadas das máquinas de cada rede
 * @param links ligações entre redes: [{ from, to, srcIps? }] (a rede "from" inicia conexões para "to";
 *   com srcIps, só as máquinas com esses IPs; lista vazia = ninguém)
 */
export function buildPolicy(networks, routesByNetwork = {}, links = []) {
  const grants = [];
  const byName = new Map(networks.map((n) => [n.name, n]));
  const routesOf = (n) => {
    // Rota 4via6 só vale na rede dona do site ID (o ID do site é o ID da rede).
    const ownRoute = (r) => { const v = fromVia(r); return !v || v.siteId === n.id; };
    return [...new Set((routesByNetwork[n.name] || []).filter((r) => !isExitRoute(r) && ownRoute(r)))].sort();
  };
  for (const n of networks) {
    grants.push({ src: [`${n.name}@`], dst: [`${n.name}@`, ...routesOf(n)], ip: ['*'] });
  }
  for (const n of networks.filter((x) => x.is_support)) {
    grants.push({ src: [`${n.name}@`], dst: ['*'], ip: ['*'] });
  }
  const seen = new Set();
  for (const l of links) {
    const from = byName.get(l.from);
    const to = byName.get(l.to);
    // ligação com rede que não existe, consigo mesma, repetida ou de rede de suporte (já alcança tudo): ignorada
    if (!from || !to || from === to || from.is_support || seen.has(`${l.from}>${l.to}`)) continue;
    if (l.srcIps && !l.srcIps.length) continue;
    seen.add(`${l.from}>${l.to}`);
    const src = l.srcIps ? [...new Set(l.srcIps)].sort() : [`${from.name}@`];
    grants.push({ src, dst: [`${to.name}@`, ...routesOf(to)], ip: ['*'] });
  }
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

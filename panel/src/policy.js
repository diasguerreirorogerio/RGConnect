// Gera a política de acesso do Headscale a partir das redes do painel.
//
// Regras:
//  - Máquinas de uma rede só enxergam máquinas da mesma rede e as sub-redes
//    (rotas aprovadas) anunciadas por máquinas dessa rede.
//  - Redes marcadas como "suporte" (técnicos) podem iniciar conexões para
//    qualquer máquina e qualquer sub-rede de qualquer rede. As outras redes não
//    iniciam conexões para a rede de suporte (a resposta das conexões abertas pelo
//    técnico passa normalmente, porque o filtro é com estado).
//  - Sem redes cadastradas, nada se comunica.

import { isExitRoute, fromVia } from './routes.js';

/**
 * @param networks lista de redes (name, is_support)
 * @param routesByNetwork { [nomeDaRede]: string[] } rotas aprovadas das máquinas de cada rede
 */
export function buildPolicy(networks, routesByNetwork = {}) {
  const grants = [];
  for (const n of networks) {
    // Rota 4via6 só vale na rede dona do site ID (o ID do site é o ID da rede).
    const ownRoute = (r) => { const v = fromVia(r); return !v || v.siteId === n.id; };
    const routes = [...new Set((routesByNetwork[n.name] || []).filter((r) => !isExitRoute(r) && ownRoute(r)))].sort();
    grants.push({ src: [`${n.name}@`], dst: [`${n.name}@`, ...routes], ip: ['*'] });
  }
  for (const n of networks.filter((x) => x.is_support)) {
    grants.push({ src: [`${n.name}@`], dst: ['*'], ip: ['*'] });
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

// Gera a política de acesso do Headscale a partir das redes do painel.
//
// Regras:
//  - Máquinas de uma rede só enxergam máquinas da mesma rede.
//  - Redes marcadas como "suporte" (técnicos) podem iniciar conexões para
//    qualquer máquina de qualquer rede. As outras redes não iniciam conexões
//    para a rede de suporte (a resposta das conexões abertas pelo técnico passa
//    normalmente, porque o filtro é com estado).
//  - Sem redes cadastradas, nada se comunica.

export function buildPolicy(networks) {
  const grants = [];
  for (const n of networks) {
    grants.push({ src: [`${n.name}@`], dst: [`${n.name}@`], ip: ['*'] });
  }
  for (const n of networks.filter((x) => x.is_support)) {
    grants.push({ src: [`${n.name}@`], dst: ['*'], ip: ['*'] });
  }
  return { grants };
}

export function policyToString(policy) {
  return JSON.stringify(policy, null, 2);
}

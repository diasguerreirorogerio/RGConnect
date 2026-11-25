// Rotas de sub-rede: validação de CIDR IPv4 e conversão para 4via6.
//
// 4via6: o Tailscale representa uma sub-rede IPv4 de um "site" como um prefixo IPv6
//   fd7a:115c:a1e0:b1a:0:SITE:AAAA:BBBB/(96 + tamanho do prefixo IPv4)
// Assim, várias lojas com a mesma faixa (ex.: 192.168.0.0/24) não conflitam.
// O endereço 192.168.0.50 da rede com site 7 fica acessível pelo nome 192-168-0-50-via-7.

const VIA_PREFIX = [0xfd7a, 0x115c, 0xa1e0, 0x0b1a];
export const MAX_SITE_ID = 65535;

export function parseIPv4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(s).trim());
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

export function ipv4ToString(n) {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

/** Valida e normaliza um CIDR IPv4 privado. Retorna { cidr, addr, bits } ou lança Error. */
export function parseIPv4Cidr(input) {
  const m = /^\s*([\d.]+)\s*\/\s*(\d{1,2})\s*$/.exec(String(input || ''));
  if (!m) throw new Error('Informe a sub-rede no formato 192.168.0.0/24.');
  const addr = parseIPv4(m[1]);
  const bits = Number(m[2]);
  if (addr === null || bits < 8 || bits > 32) throw new Error('Sub-rede inválida. Use algo como 192.168.0.0/24.');
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  const net = (addr & mask) >>> 0;
  const isPrivate =
    (net >>> 24) === 10 ||
    ((net >>> 20) === ((172 << 4) | 1)) || // 172.16.0.0/12
    ((net >>> 16) === ((192 << 8) | 168)); // 192.168.0.0/16
  if (!isPrivate) throw new Error('Use uma faixa de rede local privada (10.x, 172.16 a 172.31.x ou 192.168.x).');
  if ((net >>> 22) === ((100 << 2) | 1)) throw new Error('Essa faixa é usada pela própria VPN.');
  return { cidr: `${ipv4ToString(net)}/${bits}`, addr: net, bits };
}

/** Formata 8 grupos de 16 bits como IPv6 no padrão RFC 5952 (igual ao Go). */
function formatIPv6(groups) {
  let bestStart = -1, bestLen = 0;
  for (let i = 0; i < 8;) {
    if (groups[i] !== 0) { i++; continue; }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLen && j - i >= 2) { bestStart = i; bestLen = j - i; }
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestStart < 0) return hex.join(':');
  const left = hex.slice(0, bestStart).join(':');
  const right = hex.slice(bestStart + bestLen).join(':');
  return `${left}::${right}`;
}

function parseIPv6(s) {
  const str = String(s).toLowerCase();
  if (!/^[0-9a-f:]+$/.test(str)) return null;
  const halves = str.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail].map((h) => parseInt(h, 16));
  if (groups.length !== 8 || groups.some((g) => Number.isNaN(g) || g > 0xffff)) return null;
  return groups;
}

/** Converte uma sub-rede IPv4 + site ID no prefixo 4via6. */
export function toVia(siteId, ipv4Cidr) {
  if (!Number.isInteger(siteId) || siteId < 1 || siteId > MAX_SITE_ID) throw new Error('Site ID inválido.');
  const { addr, bits } = parseIPv4Cidr(ipv4Cidr);
  const groups = [...VIA_PREFIX, 0, siteId, addr >>> 16, addr & 0xffff];
  return `${formatIPv6(groups)}/${96 + bits}`;
}

/** Se o prefixo for 4via6, retorna { siteId, cidr }. Caso contrário, null. */
export function fromVia(prefix) {
  const [ip, len] = String(prefix).split('/');
  const groups = parseIPv6(ip);
  if (!groups || len === undefined) return null;
  if (!VIA_PREFIX.every((g, i) => groups[i] === g)) return null;
  const bits = Number(len) - 96;
  if (bits < 0 || bits > 32) return null;
  const siteId = groups[4] * 65536 + groups[5];
  const addr = ((groups[6] << 16) >>> 0) + groups[7];
  return { siteId, cidr: `${ipv4ToString(addr)}/${bits}` };
}

export function isExitRoute(prefix) {
  return prefix === '0.0.0.0/0' || prefix === '::/0';
}

/** Descrição de uma rota para o painel. */
export function describeRoute(prefix) {
  const via = fromVia(prefix);
  if (via) {
    const [base] = via.cidr.split('/');
    const example = base.replace(/\.0$/, '.10');
    return {
      route: prefix, mode: 'via', cidr: via.cidr, siteId: via.siteId,
      howToAccess: `${example.replaceAll('.', '-')}-via-${via.siteId}`,
    };
  }
  return { route: prefix, mode: 'direct', cidr: prefix, siteId: null, howToAccess: prefix.split('/')[0].replace(/\.0$/, '.10') };
}

/** Comandos para o computador da loja anunciar as rotas. */
export function routerCommands(routes) {
  const list = routes.join(',');
  const linuxForward =
    "echo 'net.ipv4.ip_forward = 1' | sudo tee /etc/sysctl.d/99-rgconnect.conf\n" +
    "echo 'net.ipv6.conf.all.forwarding = 1' | sudo tee -a /etc/sysctl.d/99-rgconnect.conf\n" +
    'sudo sysctl -p /etc/sysctl.d/99-rgconnect.conf';
  if (!routes.length) {
    return {
      windows: '& "C:\\Program Files\\Tailscale\\tailscale.exe" set --advertise-routes=',
      linux: 'sudo tailscale set --advertise-routes=',
    };
  }
  return {
    windows: `& "C:\\Program Files\\Tailscale\\tailscale.exe" set --advertise-routes=${list}`,
    linux: `${linuxForward}\nsudo tailscale set --advertise-routes=${list}`,
  };
}

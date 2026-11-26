#!/usr/bin/env bash
# Passa o RGConnect para um domínio próprio (em vez de hs.<IP>.sslip.io e vpn.<IP>.sslip.io).
# Uso:  sudo ./scripts/dominio-configurar.sh [dominio.com.br] [--so-novos] [--sem-checar-dns]
#
# Por quê: com sslip.io o IP faz parte do endereço. Se o IP do servidor mudar, todas as máquinas perdem o contato e precisam ser
# reconectadas uma a uma. Com um domínio seu, trocar de IP vira só mudar o registro DNS.
#
# Antes de rodar, no painel do seu provedor de DNS, crie DOIS registros do tipo A apontando para o IP do VPS (PUBLIC_IP do .env):
#     vpn.SEUDOMINIO   ->  IP do VPS      (painel)
#     hs.SEUDOMINIO    ->  IP do VPS      (servidor de controle das máquinas)
# Se o DNS estiver na Cloudflare, deixe a nuvem CINZA (somente DNS): o proxy laranja não serve para a VPN.
#
# O que o script faz:
#   - confere se os dois nomes já apontam para o IP do VPS;
#   - guarda uma cópia do .env (.env.antes-dominio-<hora>) e troca HS_HOST e VPN_HOST;
#   - por padrão MANTÉM os endereços antigos funcionando (caddy/sites/legado.caddy): as máquinas que já entraram continuam
#     conectadas, e as novas já entram pelo domínio. Com --so-novos, os antigos deixam de responder;
#   - sobe os serviços, espera o painel responder no endereço novo (o Caddy emite os certificados) e, se não responder,
#     VOLTA ao que estava antes.
set -euo pipefail
cd "$(dirname "$0")/.."

[[ -f .env ]] || { echo "Não achei o .env. Rode primeiro o ./install.sh." >&2; exit 1; }
[[ $EUID -eq 0 ]] || { echo "Rode com sudo." >&2; exit 1; }

NEW_DOMAIN=""; KEEP_LEGACY=1; CHECK_DNS=1
for a in "$@"; do
  case "$a" in
    --so-novos) KEEP_LEGACY=0 ;;
    --sem-checar-dns) CHECK_DNS=0 ;;
    -h|--help) sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "Opção desconhecida: $a" >&2; exit 2 ;;
    *) NEW_DOMAIN="$a" ;;
  esac
done

set -a; . ./.env; set +a
ask() { local r; read -r -p "$1 " r || true; printf '%s' "$r"; }
set_env() { # set_env CHAVE VALOR  (troca a linha existente ou acrescenta; valor vazio é permitido)
  if grep -q "^$1=" .env; then
    local v="$2"; v="${v//\\/\\\\}"; v="${v//&/\\&}"; v="${v//|/\\|}"
    sed -i "s|^$1=.*|$1=$v|" .env
  else printf '%s=%s\n' "$1" "$2" >> .env; fi
}
HOST_RE='^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$'
valid_host() { [[ "$1" =~ $HOST_RE ]]; }

echo "== Domínio próprio para o RGConnect =="
echo "Hoje: painel https://${VPN_HOST}  e  servidor de controle https://${HS_HOST}"
echo

if [[ -z "$NEW_DOMAIN" ]]; then NEW_DOMAIN="$(ask "Seu domínio (ex.: exemplo.com.br):")"; fi
NEW_DOMAIN="${NEW_DOMAIN,,}"; NEW_DOMAIN="${NEW_DOMAIN#https://}"; NEW_DOMAIN="${NEW_DOMAIN#http://}"; NEW_DOMAIN="${NEW_DOMAIN%%/*}"
valid_host "$NEW_DOMAIN" || { echo "Domínio inválido: '$NEW_DOMAIN'. Use algo como exemplo.com.br." >&2; exit 1; }
[[ "$NEW_DOMAIN" != *sslip.io ]] || { echo "Informe o SEU domínio, não um endereço sslip.io." >&2; exit 1; }

def_vpn="vpn.${NEW_DOMAIN}"; def_hs="hs.${NEW_DOMAIN}"
NEW_VPN="$(ask "Endereço do painel [${def_vpn}]:")"; NEW_VPN="${NEW_VPN:-$def_vpn}"; NEW_VPN="${NEW_VPN,,}"
NEW_HS="$(ask "Endereço do servidor de controle [${def_hs}]:")"; NEW_HS="${NEW_HS:-$def_hs}"; NEW_HS="${NEW_HS,,}"
valid_host "$NEW_VPN" && valid_host "$NEW_HS" || { echo "Endereço inválido." >&2; exit 1; }
[[ "$NEW_VPN" != "$NEW_HS" ]] || { echo "O painel e o servidor de controle precisam ter endereços diferentes." >&2; exit 1; }

# 1. o DNS precisa já apontar para este VPS: sem isso o Caddy não consegue o certificado
dns_ok=1
if [[ $CHECK_DNS -eq 1 ]]; then
  for h in "$NEW_VPN" "$NEW_HS"; do
    ip4="$(getent ahostsv4 "$h" 2>/dev/null | awk 'NR==1 {print $1}')"
    if [[ "$ip4" == "$PUBLIC_IP" ]]; then echo "ok   $h -> $ip4"
    else echo "FAIL $h resolve para '${ip4:-nada}', esperado $PUBLIC_IP"; dns_ok=0; fi
    ip6="$(getent ahostsv6 "$h" 2>/dev/null | awk '$1 !~ /^::ffff:/ {print $1; exit}')"
    [[ -z "$ip6" ]] || echo "aviso: $h tem registro IPv6 ($ip6). O servidor só atende em IPv4 aqui: remova o registro AAAA ou as máquinas podem tentar por ele."
  done
  if [[ $dns_ok -ne 1 ]]; then
    cat >&2 <<EOF

O DNS ainda não aponta para este VPS. No painel do seu provedor de DNS, crie dois registros do tipo A:
    ${NEW_VPN}   ->  ${PUBLIC_IP}
    ${NEW_HS}   ->  ${PUBLIC_IP}
(na Cloudflare, com a nuvem cinza). Espere alguns minutos e rode este script de novo. Nada foi alterado.
EOF
    exit 1
  fi
fi

# 2. já está usando estes endereços?
if [[ "$NEW_VPN" == "$VPN_HOST" && "$NEW_HS" == "$HS_HOST" ]]; then
  echo "O RGConnect já usa estes endereços. Nada a fazer."
  exit 0
fi

OLD_VPN="$VPN_HOST"; OLD_HS="$HS_HOST"
if [[ $KEEP_LEGACY -eq 1 ]]; then
  if [[ -n "${VPN_HOST_LEGADO:-}" && "$VPN_HOST_LEGADO" != "$OLD_VPN" ]]; then
    echo "Atenção: os endereços antigos que ainda estavam ativos (${VPN_HOST_LEGADO} e ${HS_HOST_LEGADO:-}) deixarão de responder:"
    echo "o legado guarda só o par anterior (${OLD_VPN} e ${OLD_HS}). Máquinas que ainda usam os mais antigos precisarão ser reconectadas."
    r="$(ask "Continuar? [s/N]")"; [[ "$r" =~ ^[sS]$ ]] || { echo "Cancelado. Nada foi alterado."; exit 1; }
  fi
else
  echo "Modo --so-novos: os endereços antigos (${OLD_VPN} e ${OLD_HS}) deixam de responder."
  echo "Todas as máquinas que entraram por eles perdem o contato até serem reconectadas."
  r="$(ask "Continuar? [s/N]")"; [[ "$r" =~ ^[sS]$ ]] || { echo "Cancelado. Nada foi alterado."; exit 1; }
fi

# 3. cópia do que existe, para poder voltar
stamp="$(date +%Y%m%d-%H%M%S)"
ENV_BACKUP=".env.antes-dominio-${stamp}"
cp -p .env "$ENV_BACKUP"; chmod 600 "$ENV_BACKUP"
LEGACY_FILE="caddy/sites/legado.caddy"
LEGACY_BACKUP=""
if [[ -f "$LEGACY_FILE" ]]; then LEGACY_BACKUP="$(mktemp)"; cp -p "$LEGACY_FILE" "$LEGACY_BACKUP"; fi

write_legacy() { # write_legacy HOST_PAINEL HOST_CONTROLE
  cat > "$LEGACY_FILE" <<EOF
# Gerado por scripts/dominio-configurar.sh: os endereços ANTIGOS continuam respondendo, para as máquinas que já entraram por eles.
# Para desligar: apague este arquivo (e os campos HS_HOST_LEGADO/VPN_HOST_LEGADO do .env) e rode: docker compose restart caddy

# Detecção de portal cativo do Tailscale (precisa responder em HTTP puro).
http://$2 {
	handle /generate_204 {
		respond 204
	}
	handle {
		redir https://{host}{uri}
	}
}

# Servidor de controle (Headscale).
$2 {
	reverse_proxy headscale:8080
}

# Painel.
$1 {
	encode zstd gzip
	header {
		Strict-Transport-Security "max-age=31536000"
		X-Content-Type-Options "nosniff"
		X-Frame-Options "DENY"
		Referrer-Policy "no-referrer"
		-Server
	}
	reverse_proxy panel:3000
}
EOF
}

rollback() {
  echo "Voltando ao que estava antes..." >&2
  cp -p "$ENV_BACKUP" .env
  if [[ -n "$LEGACY_BACKUP" ]]; then cp -p "$LEGACY_BACKUP" "$LEGACY_FILE"; else rm -f "$LEGACY_FILE"; fi
  docker compose up -d >/dev/null 2>&1 || true
  echo "Restaurado. O .env anterior está em $ENV_BACKUP." >&2
}

# 4. aplica
set_env HS_HOST "$NEW_HS"
set_env VPN_HOST "$NEW_VPN"
if [[ $KEEP_LEGACY -eq 1 ]]; then
  set_env HS_HOST_LEGADO "$OLD_HS"
  set_env VPN_HOST_LEGADO "$OLD_VPN"
  write_legacy "$OLD_VPN" "$OLD_HS"
else
  set_env HS_HOST_LEGADO ""
  set_env VPN_HOST_LEGADO ""
  rm -f "$LEGACY_FILE"
fi
chmod 600 .env

echo
echo "Subindo os serviços com os endereços novos (o Caddy emite os certificados; pode levar um minuto)..."
docker compose up -d

# A conferência fala direto com o Caddy deste servidor (--resolve ... 127.0.0.1): não depende de o VPS alcançar o próprio IP público,
# e ainda confere o certificado e o roteamento do endereço novo.
health() { curl -fsS -m 10 --resolve "$1:443:127.0.0.1" "https://$1/health" 2>/dev/null || true; }
ok=0
for _ in $(seq 1 "${DOMINIO_TENTATIVAS:-45}"); do
  if [[ "$(health "$NEW_VPN")" == "ok" ]]; then ok=1; break; fi
  sleep "${DOMINIO_ESPERA_S:-2}"
done
if [[ $ok -ne 1 ]]; then
  echo "O painel não respondeu em https://${NEW_VPN}/health." >&2
  echo "Veja o motivo com: docker compose logs --tail=50 caddy   (certificado? portas 80 e 443 liberadas? DNS?)" >&2
  rollback
  exit 1
fi
echo "ok   painel responde em https://${NEW_VPN}"
if [[ $KEEP_LEGACY -eq 1 ]]; then
  if [[ "$(health "$OLD_VPN")" == "ok" ]]; then echo "ok   o endereço antigo continua respondendo: https://${OLD_VPN}"
  else echo "aviso: o endereço antigo (${OLD_VPN}) não respondeu agora; confira com ./scripts/diagnostico.sh"; fi
fi

cat <<EOF

Pronto. Painel:               https://${NEW_VPN}
        Servidor de controle: https://${NEW_HS}

O que mudou para as máquinas:
  - Máquinas NOVAS já entram pelo domínio (o painel entrega o endereço novo no link de convite, no app e nos scripts).
  - Máquinas que JÁ entraram continuam funcionando pelos endereços antigos$( [[ $KEEP_LEGACY -eq 1 ]] && echo " (mantidos)" || echo " (que agora NÃO respondem: reconecte cada uma)" ).
    Para mudá-las para o domínio, no app: Rede > Sair da rede e entrar de novo (ou, em Configurações, ajuste o endereço do painel).
    Faça isso com calma; só é obrigatório antes de trocar o IP do servidor.

Guarde: a cópia do .env anterior está em ${ENV_BACKUP} (tem segredos; apague quando não precisar mais).
Confira tudo com: sudo ./scripts/diagnostico.sh
EOF

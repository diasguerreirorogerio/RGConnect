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
# Dois jeitos de instalação, detectados sozinhos:
#   - Caddy do docker compose (o padrão do install.sh): o que está descrito abaixo.
#   - Caddy instalado no próprio servidor (o serviço "caddy" do compose desativado por um override): o script copia os blocos que já
#     existem no Caddyfile para os nomes novos (mesmos destinos), valida, recarrega e SÓ DEPOIS troca o .env. Os blocos antigos ficam.
#     O arquivo é /etc/caddy/Caddyfile; para outro, rode com CADDYFILE=/caminho/Caddyfile.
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
    -h|--help) sed -n '2,28p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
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

# ---------- Caddy instalado no servidor ----------

# Copia, de um Caddyfile, os blocos de nível superior cujo endereço é $2 (o antigo), trocando por $3 (o novo).
# Pega também a variante http://$2. Chaves de placeholders ({$VAR}, {host}) são balanceadas e não atrapalham a contagem.
clone_blocks() { # clone_blocks ARQUIVO ANTIGO NOVO
  awk -v old="$2" -v new="$3" '
    function cnt(s, ch,   n, i) { n = 0; for (i = 1; i <= length(s); i++) if (substr(s, i, 1) == ch) n++; return n }
    function swap(line,   i) { while ((i = index(line, old)) > 0) line = substr(line, 1, i - 1) new substr(line, i + length(old)); return line }
    {
      if (!cap && depth == 0 && $0 ~ /\{[ \t]*$/) {
        hdr = $0; sub(/\{[ \t]*$/, "", hdr)
        n = split(hdr, t, /[ \t,]+/); hit = 0
        for (i = 1; i <= n; i++) { x = t[i]; sub(/^https?:\/\//, "", x); sub(/:[0-9]+$/, "", x); if (x == old) hit = 1 }
        if (hit) cap = 1
      }
      if (cap) print swap($0)
      depth += cnt($0, "{") - cnt($0, "}")
      if (cap && depth <= 0) { cap = 0; print "" }
    }' "$1"
}

# Arquivos que o Caddyfile principal importa (um nível, caminhos absolutos ou relativos à pasta dele), para achar os blocos onde estiverem.
caddy_files() { # caddy_files PRINCIPAL
  local main="$1" dir line pat f
  dir="$(dirname "$main")"
  printf '%s\n' "$main"
  while IFS= read -r line; do
    pat="$(awk '$1 == "import" {print $2}' <<<"$line")"
    [[ -n "$pat" ]] || continue
    [[ "$pat" == /* ]] || pat="$dir/$pat"
    # shellcheck disable=SC2086  # o glob do import precisa expandir
    for f in $pat; do [[ -f "$f" ]] && printf '%s\n' "$f"; done
  done < "$main"
}

host_caddy_reload() {
  if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet caddy 2>/dev/null; then systemctl reload caddy
  else caddy reload --config "$CADDYFILE" --adapter caddyfile; fi
}

host_caddy_main() {
  [[ $KEEP_LEGACY -eq 1 ]] || echo "Aviso: com o Caddy do servidor, --so-novos não apaga os blocos antigos do Caddyfile. Apague-os à mão se quiser desligá-los."
  echo "Caddy do servidor detectado (o compose não tem o serviço caddy). Caddyfile: $CADDYFILE"

  # onde estão os blocos atuais? (o novo bloco vai para o MESMO arquivo, para respeitar o jeito que você organizou)
  local target="" f
  while IFS= read -r f; do
    if grep -qF "$OLD_VPN" "$f" && grep -qF "$OLD_HS" "$f"; then target="$f"; break; fi
  done < <(caddy_files "$CADDYFILE")
  if [[ -z "$target" ]]; then
    echo "Não achei, no Caddyfile, os blocos dos endereços atuais (${OLD_VPN} e ${OLD_HS}) escritos por extenso." >&2
    echo "Sem eles não sei para onde apontar os nomes novos. Adicione à mão blocos para ${NEW_VPN} e ${NEW_HS} iguais aos atuais e rode de novo. Nada foi alterado." >&2
    exit 1
  fi
  local blocks
  blocks="$(clone_blocks "$target" "$OLD_VPN" "$NEW_VPN"; clone_blocks "$target" "$OLD_HS" "$NEW_HS")"
  if ! grep -q "reverse_proxy" <<<"$blocks" || ! grep -qF "$NEW_VPN" <<<"$blocks" || ! grep -qF "$NEW_HS" <<<"$blocks"; then
    echo "Achei os endereços atuais em $target, mas não consegui copiar os blocos (precisam ser blocos de várias linhas, com reverse_proxy)." >&2
    echo "Adicione à mão blocos para ${NEW_VPN} e ${NEW_HS} iguais aos atuais e rode de novo. Nada foi alterado." >&2
    exit 1
  fi

  local stamp ENV_BACKUP CADDY_BACKUP
  stamp="$(date +%Y%m%d-%H%M%S)"
  ENV_BACKUP=".env.antes-dominio-${stamp}"
  CADDY_BACKUP="Caddyfile.antes-dominio-${stamp}"   # na pasta do RGConnect: na do Caddy poderia ser lido por um import com *
  cp -p .env "$ENV_BACKUP"; chmod 600 "$ENV_BACKUP"
  cp -p "$target" "$CADDY_BACKUP"; chmod 600 "$CADDY_BACKUP"

  host_rollback() {
    echo "Voltando ao que estava antes..." >&2
    cp -p "$ENV_BACKUP" .env
    cp -p "$CADDY_BACKUP" "$target"
    host_caddy_reload >/dev/null 2>&1 || true
    docker compose up -d >/dev/null 2>&1 || true
    echo "Restaurado. Cópias: $ENV_BACKUP e $CADDY_BACKUP." >&2
  }

  if grep -qF "$NEW_VPN" "$target" || grep -qF "$NEW_HS" "$target"; then
    echo "O Caddyfile já tem blocos para os nomes novos; não vou duplicar."
  else
    { printf '\n# --- Adicionado por scripts/dominio-configurar.sh em %s: domínio próprio (mesmos destinos dos blocos antigos) ---\n' "$(date +%F)"
      printf '%s\n' "$blocks"; } >> "$target"
  fi

  if command -v caddy >/dev/null 2>&1; then
    if ! caddy validate --config "$CADDYFILE" --adapter caddyfile >/dev/null 2>"${TMPDIR:-/tmp}/caddy-validate.err"; then
      echo "O Caddy recusou o Caddyfile com os blocos novos:" >&2; head -n 5 "${TMPDIR:-/tmp}/caddy-validate.err" >&2
      cp -p "$CADDY_BACKUP" "$target"; echo "Caddyfile restaurado. O .env não foi tocado." >&2
      exit 1
    fi
  else
    echo "aviso: o comando caddy não está no PATH; não consegui validar o Caddyfile antes de recarregar."
  fi
  if ! host_caddy_reload; then
    echo "Não consegui recarregar o Caddy." >&2
    cp -p "$CADDY_BACKUP" "$target"; host_caddy_reload >/dev/null 2>&1 || true
    echo "Caddyfile restaurado. O .env não foi tocado." >&2
    exit 1
  fi

  # 1ª conferência, ainda SEM mexer no .env: o Caddy emite os certificados e os nomes novos precisam responder.
  echo "Esperando os nomes novos responderem (o Caddy emite os certificados; pode levar um minuto)..."
  local ok=0 _
  for _ in $(seq 1 "${DOMINIO_TENTATIVAS:-45}"); do
    if [[ "$(health "$NEW_VPN")" == "ok" ]] && curl -fsS -m 10 --resolve "${NEW_HS}:443:127.0.0.1" "https://${NEW_HS}/health" >/dev/null 2>&1; then ok=1; break; fi
    sleep "${DOMINIO_ESPERA_S:-2}"
  done
  if [[ $ok -ne 1 ]]; then
    echo "Os nomes novos não responderam (painel em https://${NEW_VPN}/health e servidor de controle em https://${NEW_HS}/health)." >&2
    echo "Veja o motivo com: journalctl -u caddy -n 50   (certificado? portas 80/443 liberadas? DNS?)" >&2
    cp -p "$CADDY_BACKUP" "$target"; host_caddy_reload >/dev/null 2>&1 || true
    echo "Caddyfile restaurado. O .env não foi tocado e nada mudou para as máquinas." >&2
    exit 1
  fi
  echo "ok   os nomes novos respondem pelo Caddy do servidor"

  # 2. agora sim: troca os endereços no .env e reinicia o Headscale e o painel
  set_env HS_HOST "$NEW_HS"
  set_env VPN_HOST "$NEW_VPN"
  chmod 600 .env
  echo "Subindo os serviços com os endereços novos..."
  docker compose up -d
  ok=0
  for _ in $(seq 1 "${DOMINIO_TENTATIVAS:-45}"); do
    if [[ "$(health "$NEW_VPN")" == "ok" ]]; then ok=1; break; fi
    sleep "${DOMINIO_ESPERA_S:-2}"
  done
  if [[ $ok -ne 1 ]]; then
    echo "O painel não respondeu em https://${NEW_VPN}/health depois de reiniciar." >&2
    host_rollback
    exit 1
  fi
  echo "ok   painel responde em https://${NEW_VPN}"
  if [[ "$(health "$OLD_VPN")" == "ok" ]]; then echo "ok   o endereço antigo continua respondendo: https://${OLD_VPN}"
  else echo "aviso: o endereço antigo (${OLD_VPN}) não respondeu agora; confira com ./scripts/diagnostico.sh"; fi

  cat <<EOF

Pronto. Painel:               https://${NEW_VPN}
        Servidor de controle: https://${NEW_HS}

O que mudou para as máquinas:
  - Máquinas NOVAS já entram pelo domínio (o painel entrega o endereço novo no link de convite, no app e nos scripts).
  - Máquinas que JÁ entraram continuam funcionando pelos endereços antigos: os blocos antigos seguem no Caddyfile (${target}).
    Para mudá-las para o domínio, no app: Rede > Sair da rede e entrar de novo.
    Faça isso com calma; só é obrigatório antes de trocar o IP do servidor.
  - Quando nenhuma máquina usar mais os endereços antigos, apague os blocos deles do Caddyfile e recarregue o Caddy.

Guarde: cópias do .env e do Caddyfile anteriores em ${ENV_BACKUP} e ${CADDY_BACKUP} (o .env tem segredos; apague quando não precisar mais).
Confira tudo com: sudo ./scripts/diagnostico.sh
EOF
}

# A conferência fala direto com o Caddy deste servidor (--resolve ... 127.0.0.1): não depende de o VPS alcançar o próprio IP público,
# e ainda confere o certificado e o roteamento do endereço novo.
health() { curl -fsS -m 10 --resolve "$1:443:127.0.0.1" "https://$1/health" 2>/dev/null || true; }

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

# Caddy do compose ou Caddy do servidor? Só vale como "do servidor" se o compose não tem o serviço caddy e existe um Caddyfile no host.
HOST_CADDY=0
if svcs="$(docker compose config --services 2>/dev/null)" && ! grep -qx caddy <<<"$svcs"; then
  HOST_CADDY=1
  CADDYFILE="${CADDYFILE:-/etc/caddy/Caddyfile}"
  if [[ ! -f "$CADDYFILE" ]]; then
    echo "O compose não tem o serviço caddy (desativado por um override?) e não achei o Caddyfile do servidor em $CADDYFILE." >&2
    echo "Se ele está em outro lugar, rode: CADDYFILE=/caminho/do/Caddyfile sudo -E ./scripts/dominio-configurar.sh $NEW_DOMAIN" >&2
    echo "Nada foi alterado." >&2
    exit 1
  fi
fi

if [[ $HOST_CADDY -eq 1 ]]; then
  host_caddy_main
  exit $?
fi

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

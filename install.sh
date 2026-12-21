#!/usr/bin/env bash
# Instalador do RGConnect (VPN estilo Hamachi com Headscale).
# Uso: sudo ./install.sh
set -euo pipefail

cd "$(dirname "$0")"
ROOT="$(pwd)"

c_ok()   { printf '\033[32m%s\033[0m\n' "$*"; }
c_warn() { printf '\033[33m%s\033[0m\n' "$*"; }
c_err()  { printf '\033[31m%s\033[0m\n' "$*" >&2; }
ask_yes() { local r; read -r -p "$1 [s/N] " r; [[ "$r" =~ ^[sSyY]$ ]]; }

if [[ $EUID -ne 0 ]]; then
  c_err "Rode como root: sudo ./install.sh"
  exit 1
fi

echo "== RGConnect: levantamento do servidor =="
. /etc/os-release 2>/dev/null && echo "Sistema: ${PRETTY_NAME:-desconhecido}"
echo "Kernel:  $(uname -r)"
echo "Memória: $(free -h | awk '/Mem:/ {print $2 " total, " $7 " disponível"}')"
echo "Disco:   $(df -h "$ROOT" | awk 'NR==2 {print $4 " livres"}')"

# Portas 80/443 ocupadas por outro serviço fora do RGConnect?
busy="$(ss -ltnpH '( sport = :80 or sport = :443 )' 2>/dev/null | grep -v docker-proxy || true)"
if [[ -n "$busy" ]]; then
  c_warn "Atenção: as portas 80/443 já estão em uso:"
  echo "$busy"
  c_warn "O Caddy do RGConnect precisa delas. Pare o serviço acima ou mova o site dele para caddy/sites/."
  ask_yes "Continuar mesmo assim?" || exit 1
fi

# Docker
if ! command -v docker >/dev/null 2>&1; then
  c_warn "Docker não encontrado."
  if ask_yes "Instalar o Docker agora (script oficial get.docker.com)?"; then
    curl -fsSL https://get.docker.com | sh
    systemctl enable --now docker
  else
    c_err "O RGConnect precisa do Docker."; exit 1
  fi
fi
docker compose version >/dev/null 2>&1 || { c_err "Plugin 'docker compose' não encontrado."; exit 1; }
c_ok "Docker OK: $(docker --version)"

# .env
if [[ ! -f .env ]]; then
  cp .env.example .env
  read -r -p "IP público do VPS [179.66.139.189]: " ip; ip="${ip:-179.66.139.189}"
  read -r -p "E-mail para o Let's Encrypt: " email
  # Domínio próprio é o recomendado: com sslip.io o IP faz parte do endereço, e trocar de IP exige reconectar todas as máquinas.
  # Dá para fazer depois: sudo ./scripts/dominio-configurar.sh
  read -r -p "Domínio próprio (ex.: exemplo.com.br; Enter usa sslip.io): " dom
  dom="$(printf '%s' "$dom" | tr '[:upper:]' '[:lower:]')"
  hs_host="hs.${ip}.sslip.io"; vpn_host="vpn.${ip}.sslip.io"
  if [[ -n "$dom" ]]; then
    if [[ "$dom" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$ && "$dom" != *sslip.io ]]; then
      hs_host="hs.${dom}"; vpn_host="vpn.${dom}"
      c_warn "Crie agora, no DNS do domínio, dois registros A apontando para ${ip}:  ${vpn_host}  e  ${hs_host}"
      c_warn "(na Cloudflare, com a nuvem cinza). Sem isso o Caddy não consegue emitir os certificados."
    else
      c_warn "Domínio inválido: usando sslip.io. Depois, rode: sudo ./scripts/dominio-configurar.sh"
    fi
  fi
  while :; do
    read -r -s -p "Senha do administrador do painel (mín. 12 caracteres, sem aspas simples): " pw; echo
    if [[ ${#pw} -lt 12 ]]; then c_warn "Senha muito curta."; continue; fi
    if [[ "$pw" == *"'"* ]]; then c_warn "Não use aspas simples na senha."; continue; fi
    break
  done
  sed -i "s|^PUBLIC_IP=.*|PUBLIC_IP=${ip}|" .env
  sed -i "s|^HS_HOST=.*|HS_HOST=${hs_host}|" .env
  sed -i "s|^VPN_HOST=.*|VPN_HOST=${vpn_host}|" .env
  sed -i "s|^ACME_EMAIL=.*|ACME_EMAIL=${email}|" .env
  # Entre aspas simples, o docker compose não interpreta $ nem outros caracteres especiais.
  grep -v '^ADMIN_PASSWORD=' .env > .env.tmp
  printf "ADMIN_PASSWORD='%s'\n" "$pw" >> .env.tmp
  mv .env.tmp .env
  sed -i "s|^SESSION_SECRET=.*|SESSION_SECRET=$(openssl rand -hex 32)|" .env
  sed -i "s|^GUACAMOLE_JSON_KEY=.*|GUACAMOLE_JSON_KEY=$(openssl rand -hex 16)|" .env
  chmod 600 .env
  c_ok ".env criado."
fi
set -a; . ./.env; set +a

mkdir -p data/headscale data/panel data/caddy/data data/caddy/config backups
chmod 700 data
# O painel roda como o usuário "node" (uid 1000) dentro do container e precisa gravar o banco dele.
chown -R 1000:1000 data/panel
chmod 700 data/panel

# Firewall
if command -v ufw >/dev/null 2>&1; then
  echo
  echo "Regras de firewall necessárias: 22/tcp (SSH), 80/tcp, 443/tcp, 443/udp, 3478/udp (STUN)."
  if ask_yes "Aplicar essas regras no ufw agora?"; then
    ufw allow 22/tcp
    ufw allow 80/tcp
    ufw allow 443/tcp
    ufw allow 443/udp
    ufw allow 3478/udp
    ufw --force enable
    ufw status
  fi
fi
c_warn "Lembre-se de liberar as mesmas portas no painel de firewall do provedor do VPS."

# Headscale primeiro, para gerar a chave de API do painel.
echo
echo "== Subindo o Headscale =="
docker compose pull headscale caddy
docker compose up -d headscale
for i in $(seq 1 30); do
  if docker compose exec -T headscale headscale health >/dev/null 2>&1; then break; fi
  sleep 2
done
docker compose exec -T headscale headscale health >/dev/null || { c_err "Headscale não iniciou. Veja: docker compose logs headscale"; exit 1; }
c_ok "Headscale no ar."

if [[ -z "${HEADSCALE_API_KEY:-}" ]]; then
  key="$(docker compose exec -T headscale headscale apikeys create --expiration 3650d | tr -d '\r' | tail -n1)"
  [[ -n "$key" ]] || { c_err "Não foi possível criar a chave de API."; exit 1; }
  sed -i "s|^HEADSCALE_API_KEY=.*|HEADSCALE_API_KEY=${key}|" .env
  export HEADSCALE_API_KEY="$key"
  c_ok "Chave de API do Headscale criada."
fi

echo
echo "== Subindo painel e Caddy =="
docker compose up -d --build
sleep 5
docker compose ps

echo
c_ok "Instalação concluída."
echo "Painel:              https://${VPN_HOST}"
echo "Servidor de controle: https://${HS_HOST}"
echo "Usuário do painel:   ${ADMIN_USER:-admin}"
echo
echo "O primeiro acesso pode demorar alguns segundos enquanto o Caddy emite os certificados."
echo "Logs: docker compose logs -f"
echo "Se algo não funcionar: sudo ./scripts/diagnostico.sh"

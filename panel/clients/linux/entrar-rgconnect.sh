#!/usr/bin/env bash
# RGConnect - entrar em uma rede no Linux.
# Uso: curl -fsSL "__PANEL_URL__/entrar.sh" | sudo bash
# Sem perguntas (varias maquinas):  curl -fsSL "__PANEL_URL__/entrar.sh?convite=CODIGO&silencioso=1" | sudo bash
#   (opcional: &nome=servidor-01). Codigo de saida: 0 entrou, 1 erro, 2 o pedido nao foi aprovado em 30 minutos.
set -euo pipefail

PANEL_URL='__PANEL_URL__'
LOGIN_SERVER='__LOGIN_SERVER__'
INVITE='__INVITE__'
SILENT='__SILENT__'
HOST_ARG='__HOSTNAME__'

if [[ $EUID -ne 0 ]]; then
  echo "Rode como root (sudo)." >&2
  exit 1
fi

if [[ "$SILENT" == "1" && -z "$INVITE" ]]; then
  echo "O modo silencioso precisa de um convite valido (?convite=CODIGO&silencioso=1)." >&2
  exit 1
fi

# Quando o script vem por pipe, o teclado precisa ser lido do terminal (no modo silencioso nada e perguntado).
if [[ "$SILENT" != "1" ]]; then
  exec 3</dev/tty
fi

if ! command -v tailscale >/dev/null 2>&1; then
  echo "== Instalando o cliente (Tailscale) =="
  curl -fsSL https://tailscale.com/install.sh | sh
fi
command -v jq >/dev/null 2>&1 || { apt-get install -y jq >/dev/null 2>&1 || dnf install -y jq >/dev/null 2>&1 || yum install -y jq >/dev/null 2>&1 || true; }
command -v jq >/dev/null 2>&1 || { echo "Instale o jq e rode de novo." >&2; exit 1; }

echo
echo "== Entrar em uma rede RGConnect =="
if [[ -n "$INVITE" ]]; then
  echo "Usando o convite $INVITE (nao precisa de senha)."
  body_base=$(jq -n --arg i "$INVITE" '{invite:$i}')
else
  read -r -u 3 -p "Nome da rede: " net
  read -r -u 3 -s -p "Senha da rede: " pass; echo
  body_base=$(jq -n --arg n "$net" --arg p "$pass" '{network:$n, password:$p}')
fi
default_host=${HOST_ARG:-$(hostname -s | tr '[:upper:]' '[:lower:]')}
host=''
if [[ "$SILENT" != "1" ]]; then
  read -r -u 3 -p "Nome desta maquina na rede [$default_host]: " host
fi
host=${host:-$default_host}
body=$(jq --arg h "$host" '. + {hostname:$h}' <<<"$body_base")

resp=$(curl -sS -X POST -H 'Content-Type: application/json' --data-binary "$body" -w $'\n%{http_code}' "$PANEL_URL/api/join")
code=${resp##*$'\n'}
json=${resp%$'\n'*}
if [[ "$code" == "202" ]]; then
  req_id=$(jq -r .requestId <<<"$json")
  token=$(jq -r .token <<<"$json")
  echo "Pedido enviado. Aguardando o administrador aprovar a entrada (Ctrl+C para desistir)..."
  started=$SECONDS
  while :; do
    if [[ "$SILENT" == "1" ]] && (( SECONDS - started >= 1800 )); then
      echo "O pedido de entrada nao foi aprovado em 30 minutos." >&2
      exit 2
    fi
    sleep 5
    resp=$(curl -sS -H "X-Join-Token: $token" -w $'\n%{http_code}' "$PANEL_URL/api/join/requests/$req_id")
    code=${resp##*$'\n'}
    json=${resp%$'\n'*}
    [[ "$code" == "202" || "$code" == "429" ]] && continue
    break
  done
  [[ "$code" == "200" ]] && echo "Entrada aprovada!"
fi
if [[ "$code" != "200" ]]; then
  echo "Nao foi possivel entrar: $(jq -r '.error // "erro desconhecido"' <<<"$json" 2>/dev/null || echo "$json")" >&2
  exit 1
fi

key=$(jq -r .authKey <<<"$json")
hn=$(jq -r .hostname <<<"$json")
netname=$(jq -r .network <<<"$json")
fqdn=$(jq -r .fqdn <<<"$json")

tailscale up --login-server="$LOGIN_SERVER" --authkey="$key" --hostname="$hn" --accept-dns=true --accept-routes=true --force-reauth --reset
sleep 2
echo
echo "Conectado a rede '$netname'."
echo "IP desta maquina na rede: $(tailscale ip -4 | head -n1)"
echo "Nome na rede:             $fqdn"

#!/usr/bin/env bash
# Confere se o RGConnect está de pé e avisa um serviço de monitoramento externo (heartbeat).
# Se o VPS inteiro cair, o aviso para de chegar e o serviço alerta você (por Telegram, e-mail etc.): o painel não consegue
# avisar de dentro de um servidor que caiu. Só avisa "tudo bem" quando TODAS as conferências passam.
#
# Conferências: Headscale e painel saudáveis no Docker, o painel respondendo por HTTPS pelo endereço público
# (Caddy, certificado e painel juntos) e disco com espaço.
#
# Configuração no .env (assistente: sudo ./scripts/monitor-configurar.sh):
#   HEARTBEAT_URL=https://...              endereço de aviso (GET), vindo do serviço de monitoramento
#   HEARTBEAT_FAIL_URL=https://...         opcional: avisado quando uma conferência falha (ex.: healthchecks.io usa .../fail)
#   HEARTBEAT_CHECK_PUBLIC=1               0 desliga a conferência pelo endereço público (ex.: VPS que não alcança o próprio IP)
#   HEARTBEAT_DISK_MAX_PERCENT=90          falha se o disco passar desse uso
# Agendamento (a cada 5 minutos):  */5 * * * * root /opt/rgconnect/scripts/heartbeat.sh
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
# shellcheck source=scripts/lib-ping.sh
. ./scripts/lib-ping.sh

[[ -f .env ]] && { set -a; . ./.env; set +a; }
[[ -n "${HEARTBEAT_URL:-}" ]] || { echo "HEARTBEAT_URL não definido no .env: monitoramento desligado (sudo ./scripts/monitor-configurar.sh)." >&2; exit 2; }

problems=()
quiet="${HEARTBEAT_QUIET:-0}"
say() { [[ "$quiet" == "1" ]] || echo "$*"; }

for c in rgconnect-headscale rgconnect-panel; do
  st="$(docker inspect -f '{{.State.Running}} {{.State.Health.Status}}' "$c" 2>/dev/null || echo 'ausente')"
  if [[ "$st" == "true healthy" ]]; then say "ok   $c saudável"
  else problems+=("$c: $st"); say "FAIL $c: $st"; fi
done

if [[ "${HEARTBEAT_CHECK_PUBLIC:-1}" == "1" && -n "${VPN_HOST:-}" ]]; then
  body="$(curl -fsS -m 10 "https://${VPN_HOST}/health" 2>/dev/null || true)"
  if [[ "$body" == "ok" ]]; then say "ok   painel responde em https://${VPN_HOST}/health"
  else problems+=("painel não respondeu em https://${VPN_HOST}/health"); say "FAIL painel não respondeu em https://${VPN_HOST}/health"; fi
fi

use="$(df --output=pcent . 2>/dev/null | tail -n1 | tr -dc '0-9')"
max="${HEARTBEAT_DISK_MAX_PERCENT:-90}"
if [[ -n "$use" && "$use" -gt "$max" ]]; then problems+=("disco com ${use}% de uso (limite ${max}%)"); say "FAIL disco com ${use}% de uso"
else say "ok   disco com ${use:-?}% de uso"; fi

if [[ ${#problems[@]} -eq 0 ]]; then
  ping_url "$HEARTBEAT_URL" || exit 1
  say "Aviso enviado a $(url_host "$HEARTBEAT_URL")."
  exit 0
fi
printf 'Problemas: %s\n' "${problems[*]}" >&2
ping_url "${HEARTBEAT_FAIL_URL:-}" || true
exit 1

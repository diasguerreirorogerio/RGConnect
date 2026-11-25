#!/usr/bin/env bash
# Configura o monitoramento externo do RGConnect (heartbeat) e os agendamentos (cron).
# Uso:  sudo ./scripts/monitor-configurar.sh
#
# Por quê: se o VPS inteiro cair, o painel não tem como avisar. Um serviço externo (healthchecks.io, Uptime Kuma etc.) espera
# um aviso a cada 5 minutos (e outro a cada dia, do backup) e alerta você quando eles param de chegar.
#
# No serviço, crie dois "checks" e copie o endereço de aviso (ping) de cada um:
#   1. VPS e painel:   período 5 minutos, tolerância 10 minutos       -> HEARTBEAT_URL
#   2. Backup diário:  período 1 dia,     tolerância 6 horas          -> BACKUP_HEARTBEAT_URL
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
CRON_DIR="${CRON_DIR:-/etc/cron.d}"

[[ -f .env ]] || { echo "Não achei o .env. Rode primeiro o ./install.sh." >&2; exit 1; }
[[ $EUID -eq 0 ]] || { echo "Rode com sudo." >&2; exit 1; }
# shellcheck source=scripts/lib-ping.sh
. ./scripts/lib-ping.sh

ask() { local r; read -r -p "$1 " r || true; printf '%s' "$r"; }
set_env() { # set_env CHAVE VALOR  (troca a linha existente ou acrescenta)
  if grep -q "^$1=" .env; then
    local v="$2"; v="${v//\\/\\\\}"; v="${v//&/\\&}"; v="${v//|/\\|}"
    sed -i "s|^$1=.*|$1=$v|" .env
  else printf '%s=%s\n' "$1" "$2" >> .env; fi
}
valid_url() { [[ "$1" =~ ^https?://[^[:space:]]+$ ]]; }

echo "== Monitoramento externo do RGConnect =="
echo "Vou pedir os endereços de aviso (ping) do seu serviço de monitoramento. Enter em branco mantém o que já está."
echo

hb="$(ask "Endereço de aviso do check 'VPS e painel' (HEARTBEAT_URL):")"
if [[ -n "$hb" ]]; then valid_url "$hb" || { echo "Endereço inválido: precisa começar com http:// ou https://." >&2; exit 1; }; set_env HEARTBEAT_URL "$hb"; fi
hbf="$(ask "Endereço avisado quando algo falha (opcional, ex.: o mesmo com /fail no healthchecks.io):")"
if [[ -n "$hbf" ]]; then valid_url "$hbf" || { echo "Endereço inválido." >&2; exit 1; }; set_env HEARTBEAT_FAIL_URL "$hbf"; fi
bk="$(ask "Endereço de aviso do check 'Backup diário' (BACKUP_HEARTBEAT_URL):")"
if [[ -n "$bk" ]]; then valid_url "$bk" || { echo "Endereço inválido." >&2; exit 1; }; set_env BACKUP_HEARTBEAT_URL "$bk"; fi
chmod 600 .env

set -a; . ./.env; set +a
[[ -n "${HEARTBEAT_URL:-}${BACKUP_HEARTBEAT_URL:-}" ]] || { echo "Nenhum endereço informado: nada a configurar." >&2; exit 1; }

# agendamentos
if [[ -n "${HEARTBEAT_URL:-}" ]]; then
  printf '# RGConnect: aviso ao monitoramento externo a cada 5 minutos\n*/5 * * * * root %s/scripts/heartbeat.sh >/dev/null 2>&1\n' "$ROOT" > "$CRON_DIR/rgconnect-heartbeat"
  chmod 644 "$CRON_DIR/rgconnect-heartbeat"
  echo "Agendado: $CRON_DIR/rgconnect-heartbeat (a cada 5 minutos)."
fi
if [[ ! -f "$CRON_DIR/rgconnect-backup" ]]; then
  r="$(ask "Não há backup diário agendado. Agendar às 3h? [S/n]")"
  if [[ ! "$r" =~ ^[nN]$ ]]; then
    printf '# RGConnect: backup diário (e envio externo, se configurado)\n0 3 * * * root %s/scripts/backup.sh >/dev/null 2>&1\n' "$ROOT" > "$CRON_DIR/rgconnect-backup"
    chmod 644 "$CRON_DIR/rgconnect-backup"
    echo "Agendado: $CRON_DIR/rgconnect-backup (todo dia às 3h)."
  fi
fi

# teste de verdade
echo
if [[ -n "${HEARTBEAT_URL:-}" ]]; then
  echo "Testando as conferências e o aviso..."
  if ./scripts/heartbeat.sh; then echo "Pronto: o serviço deve mostrar o aviso recém-chegado."
  else echo "Alguma conferência falhou (acima). Corrija e rode ./scripts/heartbeat.sh de novo." >&2; exit 1; fi
fi
if [[ -n "${BACKUP_HEARTBEAT_URL:-}" ]]; then
  echo "O check do backup recebe o aviso quando o backup diário terminar com sucesso (ou rode ./scripts/backup.sh agora)."
fi

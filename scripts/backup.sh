#!/usr/bin/env bash
# Backup do RGConnect: chaves do servidor, banco do Headscale, banco do painel e .env.
# Para os serviços por alguns segundos para garantir uma cópia consistente do SQLite.
# Agendar diariamente às 3h:  echo '0 3 * * * root /opt/rgconnect/scripts/backup.sh' > /etc/cron.d/rgconnect-backup
set -euo pipefail
cd "$(dirname "$0")/.."

KEEP_DAYS="${KEEP_DAYS:-14}"
mkdir -p backups
file="backups/rgconnect-$(date +%Y%m%d-%H%M%S).tar.gz"

docker compose stop panel headscale >/dev/null
trap 'docker compose start headscale panel >/dev/null' EXIT
tar -czf "$file" .env data/headscale data/panel
docker compose start headscale panel >/dev/null
trap - EXIT

chmod 600 "$file"
find backups -name 'rgconnect-*.tar.gz' -mtime +"$KEEP_DAYS" -delete
echo "Backup criado: $file"

# Cópia para fora do VPS (criptografada), se configurada no .env. Uma falha aqui não apaga o backup local.
ok=1
if grep -q '^BACKUP_REMOTE=.\+' .env 2>/dev/null; then
  ./scripts/backup-externo.sh "$file" || { ok=0; echo "AVISO: o backup local foi criado, mas o envio externo falhou." >&2; }
fi

# Aviso ao monitoramento externo (se configurado): só "tudo bem" quando o backup (e o envio externo, se houver) deu certo.
# Se o aviso parar de chegar, o serviço de monitoramento alerta você.
if [[ -f .env ]]; then
  # shellcheck source=scripts/lib-ping.sh
  . ./scripts/lib-ping.sh
  set -a; . ./.env; set +a
  if [[ $ok -eq 1 ]]; then ping_url "${BACKUP_HEARTBEAT_URL:-}" || true
  else ping_url "${BACKUP_HEARTBEAT_FAIL_URL:-}" || true; fi
fi
# O backup local existe: mesmo que o envio externo tenha falhado, não derruba quem chamou (atualizar.sh). A falha já foi avisada.
exit 0

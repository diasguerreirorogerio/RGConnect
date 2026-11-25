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
if grep -q '^BACKUP_REMOTE=.\+' .env 2>/dev/null; then
  ./scripts/backup-externo.sh "$file" || echo "AVISO: o backup local foi criado, mas o envio externo falhou." >&2
fi

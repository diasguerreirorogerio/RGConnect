#!/usr/bin/env bash
# Restaura um backup criado por scripts/backup.sh.
# Uso: sudo ./scripts/restaurar.sh backups/rgconnect-AAAAMMDD-HHMMSS.tar.gz
set -euo pipefail
cd "$(dirname "$0")/.."

file="${1:?Informe o arquivo de backup}"
[[ -f "$file" ]] || { echo "Arquivo não encontrado: $file" >&2; exit 1; }

read -r -p "Isso substitui os dados atuais (.env e data/). Continuar? [s/N] " r
[[ "$r" =~ ^[sS]$ ]] || exit 1

docker compose down
mv data "data.antes-restauracao-$(date +%s)" 2>/dev/null || true
tar -xzf "$file"
chown -R 1000:1000 data/panel
docker compose up -d --build
echo "Restaurado a partir de $file"

#!/usr/bin/env bash
# Restaura um backup criado por scripts/backup.sh.
# Uso: sudo ./scripts/restaurar.sh backups/rgconnect-AAAAMMDD-HHMMSS.tar.gz
set -euo pipefail
cd "$(dirname "$0")/.."

file="${1:?Informe o arquivo de backup}"
[[ -f "$file" ]] || { echo "Arquivo não encontrado: $file" >&2; exit 1; }

# Backup externo (criptografado): precisa da chave privada age que só você tem.
#   AGE_IDENTITY=/caminho/chave.txt sudo -E ./scripts/restaurar.sh rgconnect-AAAAMMDD-HHMMSS.tar.gz.age
if [[ "$file" == *.age ]]; then
  command -v age >/dev/null || { echo "Instale o age primeiro: sudo apt install age" >&2; exit 1; }
  [[ -f "${AGE_IDENTITY:-}" ]] || { echo "Informe a chave privada: AGE_IDENTITY=/caminho/chave.txt sudo -E $0 $file" >&2; exit 1; }
  dec="$(mktemp --suffix=.tar.gz)"
  trap 'rm -f "$dec"' EXIT
  age -d -i "$AGE_IDENTITY" -o "$dec" "$file" || { echo "Não consegui abrir o backup (chave errada ou arquivo corrompido)." >&2; exit 1; }
  file="$dec"
fi

read -r -p "Isso substitui os dados atuais (.env e data/). Continuar? [s/N] " r
[[ "$r" =~ ^[sS]$ ]] || exit 1

docker compose down
mv data "data.antes-restauracao-$(date +%s)" 2>/dev/null || true
tar -xzf "$file"
chown -R 1000:1000 data/panel
docker compose up -d --build
echo "Restaurado a partir de $file"

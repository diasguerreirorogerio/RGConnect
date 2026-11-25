#!/usr/bin/env bash
# Envia um backup do RGConnect para fora do VPS: criptografa com age (chave pública) e copia com rclone.
# O backup tem as chaves do servidor, então NUNCA sai do VPS sem criptografia: sem BACKUP_AGE_RECIPIENT, recusa.
# A chave privada fica só com você (veja scripts/backup-configurar.sh). Sem ela o arquivo não abre.
#
# Uso:  ./scripts/backup-externo.sh [backups/rgconnect-AAAAMMDD-HHMMSS.tar.gz]   (padrão: o mais recente)
# Configuração no .env:
#   BACKUP_REMOTE=nuvem:rgconnect          destino do rclone (remoto:pasta)
#   BACKUP_AGE_RECIPIENT=age1...           chave pública age
#   BACKUP_REMOTE_KEEP_DAYS=30             por quantos dias manter no destino (padrão 30)
set -euo pipefail
cd "$(dirname "$0")/.."

[[ -f .env ]] && { set -a; . ./.env; set +a; }
REMOTE="${BACKUP_REMOTE:-}"
RECIPIENT="${BACKUP_AGE_RECIPIENT:-}"
KEEP_DAYS="${BACKUP_REMOTE_KEEP_DAYS:-30}"

alerta() {
  # Falha silenciosa no cron passa despercebida: avisa pelo Telegram, se estiver configurado.
  echo "ERRO: $1" >&2
  if [[ -n "${TELEGRAM_BOT_TOKEN:-}" && -n "${TELEGRAM_CHAT_ID:-}" ]]; then
    curl -fsS -m 15 -o /dev/null "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage" \
      --data-urlencode "chat_id=${TELEGRAM_CHAT_ID}" \
      --data-urlencode "text=⚠️ Backup externo do RGConnect falhou: $1" || true
  fi
  exit 1
}

[[ -n "$REMOTE" ]] || { echo "BACKUP_REMOTE não definido no .env: backup externo desligado." >&2; exit 2; }
[[ "$RECIPIENT" == age1* ]] || alerta "BACKUP_AGE_RECIPIENT ausente ou inválido no .env (precisa começar com age1). Recusei enviar sem criptografia."
command -v age >/dev/null || alerta "age não instalado (sudo apt install age)."
command -v rclone >/dev/null || alerta "rclone não instalado (sudo apt install rclone)."

file="${1:-$(ls -1t backups/rgconnect-*.tar.gz 2>/dev/null | head -n1)}"
[[ -n "$file" && -f "$file" ]] || alerta "nenhum backup local para enviar (rode ./scripts/backup.sh)."

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
chmod 700 "$tmp"
enc="$tmp/$(basename "$file").age"

age -r "$RECIPIENT" -o "$enc" "$file" || alerta "falha ao criptografar $file."
size="$(stat -c %s "$enc")"

rclone copyto "$enc" "$REMOTE/$(basename "$enc")" --retries 3 || alerta "falha ao enviar para $REMOTE."
# Confere no destino: o arquivo existe e tem o mesmo tamanho.
remote_size="$(rclone lsjson "$REMOTE" --files-only --include "$(basename "$enc")" 2>/dev/null \
  | grep -o '"Size":[0-9]*' | head -n1 | cut -d: -f2 || true)"
[[ "${remote_size:-}" == "$size" ]] || alerta "o arquivo enviado não confere no destino (local $size bytes, destino ${remote_size:-ausente})."

# Só apaga os antigos depois de um envio confirmado, e nunca o que acabou de subir.
rclone delete "$REMOTE" --include 'rgconnect-*.tar.gz.age' --min-age "${KEEP_DAYS}d" || echo "Aviso: não consegui limpar os backups antigos no destino." >&2

mkdir -p backups
date +%s > backups/.ultimo-externo
echo "Backup externo enviado: $REMOTE/$(basename "$enc") ($size bytes, criptografado)"

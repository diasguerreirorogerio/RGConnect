#!/usr/bin/env bash
# Configura o backup externo do RGConnect (criptografado com age, enviado com rclone).
# Uso:  sudo ./scripts/backup-configurar.sh
#
# A chave PRIVADA é gerada aqui, mostrada uma única vez e apagada do VPS. No .env fica só a chave
# pública. Se o VPS for invadido ou roubado, quem pegar os backups da nuvem não consegue abri-los.
# Em troca, se você perder a chave privada, os backups externos não abrem mais: guarde-a bem.
set -euo pipefail
cd "$(dirname "$0")/.."

[[ -f .env ]] || { echo "Não achei o .env. Rode primeiro o ./install.sh." >&2; exit 1; }
[[ $EUID -eq 0 ]] || { echo "Rode com sudo." >&2; exit 1; }

ask() { local r; read -r -p "$1 " r || true; printf '%s' "$r"; }
set_env() { # set_env CHAVE VALOR  (troca a linha existente ou acrescenta)
  if grep -q "^$1=" .env; then
    local v="$2"; v="${v//\\/\\\\}"; v="${v//&/\\&}"; v="${v//|/\\|}"
    sed -i "s|^$1=.*|$1=$v|" .env
  else printf '%s=%s\n' "$1" "$2" >> .env; fi
}

echo "== Backup externo do RGConnect =="
echo "Vou: (1) conferir age e rclone, (2) escolher o destino, (3) gerar a chave de criptografia, (4) testar."
echo

# 1. ferramentas
missing=()
command -v age >/dev/null || missing+=(age)
command -v rclone >/dev/null || missing+=(rclone)
if [[ ${#missing[@]} -gt 0 ]]; then
  r="$(ask "Faltam: ${missing[*]}. Instalar com apt agora? [S/n]")"
  [[ "$r" =~ ^[nN]$ ]] && { echo "Instale (${missing[*]}) e rode de novo."; exit 1; }
  apt-get install -y "${missing[@]}"
fi

# 2. destino
if [[ -z "$(rclone listremotes 2>/dev/null)" ]]; then
  echo "O rclone ainda não tem nenhum destino. Vou abrir o assistente dele."
  echo "Crie um destino (por exemplo Google Drive, Backblaze B2 ou S3) e lembre o nome que você der."
  ask "Aperte Enter para abrir o 'rclone config'..." >/dev/null
  rclone config
fi
echo "Destinos do rclone disponíveis:"
rclone listremotes | sed 's/^/  /'
remote="$(ask "Nome do destino (sem os dois-pontos, ex.: nuvem):")"
remote="${remote%:}"
rclone listremotes | grep -qx "${remote}:" || { echo "Destino '$remote' não existe no rclone." >&2; exit 1; }
folder="$(ask "Pasta dentro do destino [rgconnect-backups]:")"
folder="${folder:-rgconnect-backups}"
BACKUP_REMOTE="${remote}:${folder}"
rclone mkdir "$BACKUP_REMOTE" || { echo "Não consegui criar/acessar $BACKUP_REMOTE." >&2; exit 1; }

# 3. chave de criptografia
recipient="${BACKUP_AGE_RECIPIENT_EXISTENTE:-}"
if [[ -z "$recipient" ]]; then
  r="$(ask "Você já tem uma chave pública age (age1...) para usar? [s/N]")"
  if [[ "$r" =~ ^[sS]$ ]]; then
    recipient="$(ask "Cole a chave pública (age1...):")"
    [[ "$recipient" == age1* ]] || { echo "Chave pública inválida." >&2; exit 1; }
  fi
fi
if [[ -z "$recipient" ]]; then
  tmp="$(mktemp -d)"; chmod 700 "$tmp"
  trap 'shred -u "$tmp"/chave.txt 2>/dev/null || true; rm -rf "$tmp"' EXIT
  age-keygen -o "$tmp/chave.txt" 2>/dev/null
  recipient="$(age-keygen -y "$tmp/chave.txt")"
  echo
  echo "================ CHAVE PRIVADA (aparece só esta vez) ================"
  cat "$tmp/chave.txt"
  echo "====================================================================="
  echo "Copie TUDO acima (as 3 linhas) para o seu gerenciador de senhas e para outro lugar seguro."
  echo "Ela NÃO fica no VPS. Sem ela, os backups externos não abrem. Não coloque no mesmo lugar dos backups."
  while true; do
    read -r -p "Digite 'salvei' quando tiver guardado a chave: " ok || { echo "Entrada encerrada: o backup externo NÃO foi configurado." >&2; exit 1; }
    [[ "$ok" == "salvei" ]] && break
  done
  shred -u "$tmp/chave.txt"
  clear 2>/dev/null || true
  echo "Chave privada apagada do VPS."
fi

set_env BACKUP_REMOTE "$BACKUP_REMOTE"
set_env BACKUP_AGE_RECIPIENT "$recipient"
grep -q '^BACKUP_REMOTE_KEEP_DAYS=' .env || set_env BACKUP_REMOTE_KEEP_DAYS 30
chmod 600 .env
echo ".env atualizado: BACKUP_REMOTE=$BACKUP_REMOTE"

# 4. teste real
r="$(ask "Rodar um backup agora para testar o envio? (para os serviços por alguns segundos) [S/n]")"
if [[ ! "$r" =~ ^[nN]$ ]]; then
  ./scripts/backup.sh
  [[ -f backups/.ultimo-externo ]] && echo "Teste OK: o backup chegou ao destino." \
    || { echo "O backup local foi feito, mas o envio externo não confirmou. Veja a mensagem acima." >&2; exit 1; }
fi
echo
echo "Pronto. O backup diário das 3h já envia para fora do VPS (se o cron do README estiver ativo)."
echo "Para restaurar de um backup externo, veja a seção 'Backup externo' do README."

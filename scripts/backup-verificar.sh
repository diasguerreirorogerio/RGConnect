#!/usr/bin/env bash
# Verifica que o backup externo do RGConnect realmente abre e tem tudo: um backup que ninguém testou é uma esperança.
# Não toca nos dados do VPS: baixa para uma pasta temporária, confere e apaga.
#
# Dois modos:
#   ./scripts/backup-verificar.sh --sem-chave   rápido, para o dia a dia (e o cron): o backup mais recente existe no destino,
#                                               é recente, tem tamanho plausível e é um arquivo age. NÃO abre o arquivo.
#   ./scripts/backup-verificar.sh               completo, uma vez por mês: baixa o mais recente, abre com a chave privada
#                                               (cole quando pedir: ela não é gravada em disco), confere o conteúdo e a
#                                               integridade dos bancos SQLite.
# Um arquivo específico (do destino ou local) também serve:  ./scripts/backup-verificar.sh rgconnect-AAAAMMDD-HHMMSS.tar.gz.age
# Opcional: AGE_IDENTITY=/caminho/chave.txt (em vez de colar), BACKUP_MAX_AGE_DAYS=3 (idade máxima do mais recente).
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

[[ -f .env ]] && { set -a; . ./.env; set +a; }
REMOTE="${BACKUP_REMOTE:-}"
MAX_AGE_DAYS="${BACKUP_MAX_AGE_DAYS:-3}"
MODE=full
ARG=""
for a in "$@"; do
  case "$a" in
    --sem-chave) MODE=light ;;
    -h|--help) sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) ARG="$a" ;;
  esac
done

fails=0
ok()   { echo "ok   $*"; }
bad()  { echo "FAIL $*"; fails=$((fails + 1)); }

command -v age >/dev/null || { echo "Instale o age (sudo apt install age)." >&2; exit 2; }
if [[ -z "$ARG" || ! -f "$ARG" ]]; then
  [[ -n "$REMOTE" ]] || { echo "BACKUP_REMOTE não definido no .env e nenhum arquivo local informado." >&2; exit 2; }
  command -v rclone >/dev/null || { echo "Instale o rclone (sudo apt install rclone)." >&2; exit 2; }
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
chmod 700 "$tmp"

# 1. qual arquivo
local_file=""
if [[ -n "$ARG" && -f "$ARG" ]]; then
  local_file="$ARG"; name="$(basename "$ARG")"; source_desc="arquivo local"
else
  name="${ARG:-$(rclone lsf "$REMOTE" --files-only --include 'rgconnect-*.tar.gz.age' 2>/dev/null | sort | tail -n1)}"
  source_desc="$REMOTE"
  if [[ -z "$name" ]]; then bad "nenhum backup rgconnect-*.tar.gz.age em $REMOTE"; echo; echo "$fails problema(s)."; exit 1; fi
fi
ok "backup escolhido: $name ($source_desc)"

# 2. recência (o nome tem a data: rgconnect-AAAAMMDD-HHMMSS.tar.gz.age)
if [[ "$name" =~ ^rgconnect-([0-9]{4})([0-9]{2})([0-9]{2})-([0-9]{2})([0-9]{2})([0-9]{2})\.tar\.gz\.age$ ]]; then
  when="${BASH_REMATCH[1]}-${BASH_REMATCH[2]}-${BASH_REMATCH[3]} ${BASH_REMATCH[4]}:${BASH_REMATCH[5]}:${BASH_REMATCH[6]}"
  ts="$(date -d "$when" +%s 2>/dev/null || echo 0)"
  days=$(( ($(date +%s) - ts) / 86400 ))
  if [[ "$ts" -eq 0 ]]; then bad "não entendi a data no nome do arquivo"
  elif [[ $days -le $MAX_AGE_DAYS ]]; then ok "recente: de $when (${days} dia(s))"
  else bad "o backup mais recente tem ${days} dias (máximo $MAX_AGE_DAYS): os envios pararam?"; fi
else
  bad "nome fora do padrão rgconnect-AAAAMMDD-HHMMSS.tar.gz.age"
fi

# 3. modo rápido: tamanho e cabeçalho age, sem baixar tudo nem precisar da chave
if [[ "$MODE" == "light" ]]; then
  if [[ -n "$local_file" ]]; then
    size="$(stat -c %s "$local_file")"; header="$(head -c 21 "$local_file")"
  else
    size="$(rclone lsf "$REMOTE" --files-only --format s --include "$name" 2>/dev/null | head -n1)"
    header="$(rclone cat "$REMOTE/$name" --head 21 2>/dev/null)"
  fi
  if [[ "${size:-0}" -ge 1024 ]]; then ok "tamanho plausível: ${size} bytes"; else bad "tamanho suspeito: ${size:-?} bytes (backup vazio ou truncado?)"; fi
  if [[ "$header" == "age-encryption.org/v1" ]]; then ok "é um arquivo age (criptografado)"; else bad "não parece um arquivo age válido"; fi
  echo
  [[ $fails -eq 0 ]] && { echo "Verificação rápida OK. (Não abri o arquivo: rode sem --sem-chave de vez em quando.)"; exit 0; }
  echo "$fails problema(s)."; exit 1
fi

# 4. modo completo: baixa, abre e confere
if [[ -z "$local_file" ]]; then
  rclone copyto "$REMOTE/$name" "$tmp/backup.age" --retries 3 >/dev/null 2>&1 || { bad "não consegui baixar $name"; echo; echo "$fails problema(s)."; exit 1; }
  local_file="$tmp/backup.age"
fi
ok "baixado ($(stat -c %s "$local_file") bytes)"

if [[ -n "${AGE_IDENTITY:-}" ]]; then
  [[ -f "$AGE_IDENTITY" ]] || { echo "AGE_IDENTITY aponta para um arquivo que não existe." >&2; exit 2; }
  age -d -i "$AGE_IDENTITY" -o "$tmp/backup.tar.gz" "$local_file" 2>/dev/null; rc=$?
else
  echo "Cole a chave privada age (as linhas que começam com AGE-SECRET-KEY-) e aperte Ctrl+D numa linha vazia." >&2
  echo "Ela não é gravada em disco." >&2
  identity="$(cat)"
  printf '%s\n' "$identity" | age -d -i - -o "$tmp/backup.tar.gz" "$local_file" 2>/dev/null; rc=$?
  unset identity
fi
if [[ $rc -ne 0 ]]; then
  bad "não consegui abrir o backup: chave errada ou arquivo corrompido"
  echo; echo "$fails problema(s)."; exit 1
fi
ok "abriu com a chave privada"

if ! tar -tzf "$tmp/backup.tar.gz" > "$tmp/lista.txt" 2>/dev/null; then
  bad "o arquivo abriu, mas o conteúdo (tar.gz) está corrompido"; echo; echo "$fails problema(s)."; exit 1
fi
for f in .env data/headscale/db.sqlite data/headscale/noise_private.key data/panel/rgconnect.sqlite; do
  if grep -qx "$f" "$tmp/lista.txt"; then ok "contém $f"; else bad "falta $f no backup"; fi
done

# 5. integridade dos bancos e do .env (sem mostrar nenhum segredo)
mkdir "$tmp/x"
tar -xzf "$tmp/backup.tar.gz" -C "$tmp/x" .env data/headscale/db.sqlite data/panel/rgconnect.sqlite 2>/dev/null
integrity() { # integrity ARQUIVO -> imprime "ok" ou o erro
  if command -v python3 >/dev/null; then
    python3 -I -c 'import sqlite3, sys
try:
    c = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True)
    print(c.execute("PRAGMA integrity_check").fetchone()[0])
except Exception as e:
    print("erro: %s" % e)' "$1" 2>&1
  elif command -v sqlite3 >/dev/null; then sqlite3 -readonly "$1" 'PRAGMA integrity_check' 2>&1
  else echo "sem-ferramenta"; fi
}
for db in data/headscale/db.sqlite data/panel/rgconnect.sqlite; do
  [[ -f "$tmp/x/$db" ]] || continue
  r="$(integrity "$tmp/x/$db" | head -n1)"
  case "$r" in
    ok) ok "banco $db íntegro" ;;
    sem-ferramenta) echo "aviso: sem python3 nem sqlite3, não conferi a integridade de $db" ;;
    *) bad "banco $db com problema: $r" ;;
  esac
done
if [[ -f "$tmp/x/.env" ]]; then
  for v in ADMIN_PASSWORD SESSION_SECRET HEADSCALE_API_KEY; do
    if grep -q "^$v=.\+" "$tmp/x/.env"; then ok ".env tem $v"; else bad ".env do backup sem $v"; fi
  done
fi

echo
if [[ $fails -eq 0 ]]; then
  mkdir -p backups && date +%s > backups/.ultima-verificacao
  echo "Verificação completa OK: o backup abre e tem tudo."
  exit 0
fi
echo "$fails problema(s)."
exit 1

#!/usr/bin/env bash
# Testa o backup externo (backup-externo.sh e backup-configurar.sh) com um destino rclone local e chaves age de teste.
# Precisa de: age, rclone e de root (os scripts reais rodam com sudo).   Uso: sudo ./scripts/testes/backup-externo.test.sh
set -uo pipefail
[[ $EUID -eq 0 ]] || { echo "Rode como root (sudo): os scripts testados exigem root." >&2; exit 1; }
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fails=0
check() { if [[ "$1" == "0" ]]; then echo "ok   $2"; else echo "FAIL $2"; fails=$((fails + 1)); fi; }
t() { local d="$1"; shift; if "$@"; then check 0 "$d"; else check 1 "$d"; fi; }

W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
mkdir -p "$W/repo/scripts" "$W/repo/backups" "$W/remoto" "$W/bin"
cp "$ROOT"/scripts/backup-externo.sh "$ROOT"/scripts/backup-configurar.sh "$W/repo/scripts/"
cp "$ROOT"/.env.example "$W/repo/.env"
# o configurar chama ./scripts/backup.sh no teste final: usa um falso que só cria um backup e envia
cat > "$W/repo/scripts/backup.sh" <<'EOS'
#!/usr/bin/env bash
cd "$(dirname "$0")/.."
echo dados > data.txt && tar -czf backups/rgconnect-20260102-030000.tar.gz data.txt
./scripts/backup-externo.sh backups/rgconnect-20260102-030000.tar.gz
EOS
chmod +x "$W"/repo/scripts/*.sh
cd "$W/repo" || exit 1

export RCLONE_CONFIG="$W/rclone.conf"
printf '[nuvem]\ntype = local\n' > "$RCLONE_CONFIG"
REMOTE="nuvem:$W/remoto"

age-keygen -o "$W/chave.txt" 2>/dev/null
RECIP="$(age-keygen -y "$W/chave.txt")"
echo "conteudo do backup $(date +%s%N)" > data.txt
tar -czf backups/rgconnect-20260101-030000.tar.gz data.txt
ORIG=backups/rgconnect-20260101-030000.tar.gz

# curl falso: registra o alerta que iria para o Telegram
cat > "$W/bin/curl" <<EOS
#!/usr/bin/env bash
echo "\$*" >> "$W/curl.log"
EOS
chmod +x "$W/bin/curl"
export PATH="$W/bin:$PATH"

setenv() { sed -i "s|^$1=.*|$1=$2|" .env; }

# 1. desligado sem BACKUP_REMOTE
./scripts/backup-externo.sh "$ORIG" >/dev/null 2>&1; check "$([[ $? -eq 2 ]] && echo 0 || echo 1)" "sem BACKUP_REMOTE: sai com código 2"

# 2. recusa enviar sem chave pública
setenv BACKUP_REMOTE "$REMOTE"
./scripts/backup-externo.sh "$ORIG" >/dev/null 2>&1; rc=$?
check "$([[ $rc -eq 1 ]] && echo 0 || echo 1)" "sem chave pública: recusa (código 1)"
check "$([[ -z "$(ls -A "$W/remoto")" ]] && echo 0 || echo 1)" "sem chave pública: nada foi enviado"
setenv BACKUP_AGE_RECIPIENT "chave-invalida"
./scripts/backup-externo.sh "$ORIG" >/dev/null 2>&1; rc=$?
check "$([[ $rc -eq 1 && -z "$(ls -A "$W/remoto")" ]] && echo 0 || echo 1)" "chave pública inválida: recusa"

# 3. envio criptografado, conferência e ida e volta
setenv BACKUP_AGE_RECIPIENT "$RECIP"
out="$(./scripts/backup-externo.sh "$ORIG" 2>&1)"; rc=$?
check "$rc" "envio com chave válida: código 0 ($out)"
enc="$W/remoto/rgconnect-20260101-030000.tar.gz.age"
check "$([[ -f "$enc" ]] && echo 0 || echo 1)" "arquivo .age chegou ao destino"
check "$(cmp -s "$enc" "$ORIG" && echo 1 || echo 0)" "o arquivo no destino NÃO é o backup em texto claro"
check "$(grep -q 'conteudo do backup' "$enc" && echo 1 || echo 0)" "conteúdo do backup não aparece em claro no destino"
age -d -i "$W/chave.txt" -o "$W/volta.tar.gz" "$enc" 2>/dev/null
check "$(cmp -s "$W/volta.tar.gz" "$ORIG" && echo 0 || echo 1)" "descriptografa e volta idêntico ao original"
check "$([[ -s backups/.ultimo-externo ]] && echo 0 || echo 1)" "registra o horário do último envio"
age -d -i <(age-keygen 2>/dev/null) -o /dev/null "$enc" >/dev/null 2>&1
check "$([[ $? -ne 0 ]] && echo 0 || echo 1)" "chave errada não abre o backup"

# 4. retenção: apaga só o .age antigo
touch -d '45 days ago' "$W/remoto/rgconnect-20250101-030000.tar.gz.age"
echo x > "$W/remoto/outro-arquivo.txt"; touch -d '45 days ago' "$W/remoto/outro-arquivo.txt"
./scripts/backup-externo.sh "$ORIG" >/dev/null 2>&1
check "$([[ ! -e "$W/remoto/rgconnect-20250101-030000.tar.gz.age" ]] && echo 0 || echo 1)" "retenção: apagou o backup antigo"
check "$([[ -e "$enc" ]] && echo 0 || echo 1)" "retenção: manteve o backup novo"
check "$([[ -e "$W/remoto/outro-arquivo.txt" ]] && echo 0 || echo 1)" "retenção: não mexeu em arquivo que não é backup"

# 5. falha no destino: sai com erro e avisa no Telegram
setenv BACKUP_REMOTE "nuvem:/proc/inacessivel/rgconnect"
setenv TELEGRAM_BOT_TOKEN "TOKEN"; setenv TELEGRAM_CHAT_ID "42"
: > "$W/curl.log"
./scripts/backup-externo.sh "$ORIG" >/dev/null 2>&1; rc=$?
check "$([[ $rc -eq 1 ]] && echo 0 || echo 1)" "destino inacessível: sai com código 1"
check "$(grep -q 'falhou' "$W/curl.log" && echo 0 || echo 1)" "destino inacessível: avisa pelo Telegram"
setenv TELEGRAM_BOT_TOKEN ""; setenv TELEGRAM_CHAT_ID ""

# 6. assistente de configuração (entradas simuladas): destino, pasta, gera chave, 'salvei', roda teste
cp "$ROOT"/.env.example .env
rm -rf "$W/remoto"/* backups/.ultimo-externo
saida="$(printf 'nuvem\nconfig-bk\nn\nsalvei\nS\n' | ./scripts/backup-configurar.sh 2>&1)"; rc=$?
check "$rc" "configurar: termina com sucesso"
check "$(grep -q '^BACKUP_REMOTE=nuvem:config-bk$' .env && echo 0 || echo 1)" "configurar: grava BACKUP_REMOTE no .env"
priv="$(printf '%s\n' "$saida" | grep -m1 '^AGE-SECRET-KEY-')"
check "$([[ -n "$priv" ]] && echo 0 || echo 1)" "configurar: mostra a chave privada uma vez"
pub_env="$(grep '^BACKUP_AGE_RECIPIENT=' .env | cut -d= -f2)"
printf '%s\n' "$priv" > "$W/priv.txt"
check "$([[ "$(age-keygen -y "$W/priv.txt")" == "$pub_env" ]] && echo 0 || echo 1)" "configurar: a chave pública do .env é a da chave mostrada"
check "$(grep -q 'AGE-SECRET-KEY' .env && echo 1 || echo 0)" "configurar: a chave privada NÃO está no .env"
check "$([[ -n "$(ls "$W"/repo/config-bk/*.age 2>/dev/null)" ]] && echo 0 || echo 1)" "configurar: o backup de teste chegou criptografado"
check "$([[ "$(stat -c %a .env)" == "600" ]] && echo 0 || echo 1)" "configurar: .env com permissão 600"
# sem 'salvei' (entrada acaba): não configura
cp "$ROOT"/.env.example .env
printf 'nuvem\nbk2\nn\n' | ./scripts/backup-configurar.sh >/dev/null 2>&1; rc=$?
check "$([[ $rc -ne 0 ]] && ! grep -q '^BACKUP_AGE_RECIPIENT=age1' .env && echo 0 || echo 1)" "configurar: sem confirmar 'salvei', não grava nada"

# 7. restaurar a partir de um .age (docker falso): decifra com a chave privada e restaura os dados
cp "$ROOT"/scripts/restaurar.sh scripts/
printf '#!/usr/bin/env bash\nexit 0\n' > "$W/bin/docker"; chmod +x "$W/bin/docker"
R="$W/restauro"; mkdir -p "$R/dados/data/panel" && echo "segredo-do-painel" > "$R/dados/data/panel/db.txt" && echo "X=1" > "$R/dados/.env"
tar -czf "$R/rgconnect-teste.tar.gz" -C "$R/dados" .env data
age -r "$RECIP" -o "$R/rgconnect-teste.tar.gz.age" "$R/rgconnect-teste.tar.gz"
rm -rf data; mkdir data
printf 's\n' | AGE_IDENTITY="$W/chave.txt" ./scripts/restaurar.sh "$R/rgconnect-teste.tar.gz.age" >/dev/null 2>&1; rc=$?
check "$([[ $rc -eq 0 && "$(cat data/panel/db.txt 2>/dev/null)" == "segredo-do-painel" ]] && echo 0 || echo 1)" "restaurar .age: decifra e restaura os dados"
rm -rf data; mkdir data
printf 's\n' | ./scripts/restaurar.sh "$R/rgconnect-teste.tar.gz.age" >/dev/null 2>&1; rc=$?
check "$([[ $rc -ne 0 && ! -e data/panel/db.txt ]] && echo 0 || echo 1)" "restaurar .age: sem AGE_IDENTITY, recusa e não toca nos dados"
age-keygen -o "$W/outra.txt" 2>/dev/null
printf 's\n' | AGE_IDENTITY="$W/outra.txt" ./scripts/restaurar.sh "$R/rgconnect-teste.tar.gz.age" >/dev/null 2>&1; rc=$?
check "$([[ $rc -ne 0 && ! -e data/panel/db.txt ]] && echo 0 || echo 1)" "restaurar .age: chave errada, recusa e não toca nos dados"

echo
if [[ $fails -eq 0 ]]; then echo "TODOS OS TESTES PASSARAM"; else echo "$fails FALHA(S)"; exit 1; fi

#!/usr/bin/env bash
# Testa o monitoramento externo (heartbeat.sh, monitor-configurar.sh, o aviso do backup.sh) e a verificação do backup
# (backup-verificar.sh), com docker e curl falsos, um destino rclone local e chaves age de teste.
# Precisa de: age, rclone, python3 e de root (os scripts reais rodam com sudo).   Uso: sudo ./scripts/testes/monitoramento.test.sh
set -uo pipefail
[[ $EUID -eq 0 ]] || { echo "Rode como root (sudo): os scripts testados exigem root." >&2; exit 1; }
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fails=0
check() { if [[ "$1" == "0" ]]; then echo "ok   $2"; else echo "FAIL $2"; fails=$((fails + 1)); fi; }
yes_if() { if "$@"; then echo 0; else echo 1; fi; }   # yes_if COMANDO...  -> 0 se o comando passou

W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
mkdir -p "$W/repo/scripts" "$W/repo/backups" "$W/bin" "$W/cron" "$W/remoto" "$W/tmpdir"
cp "$ROOT"/scripts/{lib-ping,heartbeat,backup,backup-externo,backup-verificar,monitor-configurar}.sh "$W/repo/scripts/"
cp "$ROOT"/.env.example "$W/repo/.env"
chmod +x "$W"/repo/scripts/*.sh
cd "$W/repo" || exit 1

# ---- docker e curl falsos -------------------------------------------------------------------------------------------
cat > "$W/bin/docker" <<'EOS'
#!/usr/bin/env bash
if [[ "$1" == "inspect" ]]; then
  name="${*: -1}"
  case "$name" in
    rgconnect-headscale) v="${FAKE_HEADSCALE:-true healthy}" ;;
    rgconnect-panel)     v="${FAKE_PANEL:-true healthy}" ;;
    *) exit 1 ;;
  esac
  [[ "$v" == "ausente" ]] && exit 1
  echo "$v"; exit 0
fi
exit 0   # docker compose stop/start etc.
EOS
cat > "$W/bin/curl" <<EOS
#!/usr/bin/env bash
for a in "\$@"; do url="\$a"; done
echo "\$url" >> "$W/curl.log"
if [[ "\$url" == */health ]]; then
  [[ "\${FAKE_HEALTH_RC:-0}" == "0" ]] || exit 22
  printf '%s' "\${FAKE_HEALTH_BODY:-ok}"; exit 0
fi
[[ "\${FAKE_PING_RC:-0}" == "0" ]] || exit 22
exit 0
EOS
chmod +x "$W/bin/docker" "$W/bin/curl"
export PATH="$W/bin:$PATH" TMPDIR="$W/tmpdir"
export RCLONE_CONFIG="$W/rclone.conf"; printf '[nuvem]\ntype = local\n' > "$RCLONE_CONFIG"

PING="https://ping.test/segredo-do-ping-123"
FAILPING="https://ping.test/segredo-do-ping-123/fail"
setenv() { if grep -q "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else echo "$1=$2" >> .env; fi; }
pings() { grep -c "^$1\$" "$W/curl.log" 2>/dev/null || true; }
reset_log() { : > "$W/curl.log"; }
unset FAKE_HEADSCALE FAKE_PANEL FAKE_HEALTH_RC FAKE_HEALTH_BODY FAKE_PING_RC

setenv VPN_HOST painel.teste
setenv HEARTBEAT_DISK_MAX_PERCENT 100

# ======================================= heartbeat.sh ===============================================================
echo "-- heartbeat"
./scripts/heartbeat.sh >/dev/null 2>&1; rc=$?
check "$([[ $rc -eq 2 ]] && echo 0 || echo 1)" "sem HEARTBEAT_URL: desligado (código 2)"

setenv HEARTBEAT_URL "$PING"
reset_log
out="$(./scripts/heartbeat.sh 2>&1)"; rc=$?
check "$rc" "tudo saudável: código 0"
check "$([[ "$(pings "$PING")" == "1" ]] && echo 0 || echo 1)" "tudo saudável: avisa o monitoramento uma vez"
check "$(grep -q 'segredo-do-ping' <<<"$out" && echo 1 || echo 0)" "a saída não mostra o token da URL de aviso"
check "$(grep -q 'painel.teste/health' "$W/curl.log" && echo 0 || echo 1)" "conferiu o painel pelo endereço público"

reset_log; FAKE_PANEL="true starting" ./scripts/heartbeat.sh >/dev/null 2>&1; rc=$?
check "$([[ $rc -eq 1 && "$(pings "$PING")" == "0" ]] && echo 0 || echo 1)" "painel não saudável: não avisa 'tudo bem'"

reset_log; FAKE_HEADSCALE="ausente" ./scripts/heartbeat.sh >/dev/null 2>&1; rc=$?
check "$([[ $rc -eq 1 && "$(pings "$PING")" == "0" ]] && echo 0 || echo 1)" "Headscale ausente: não avisa 'tudo bem'"

reset_log; FAKE_PANEL="false unhealthy" ./scripts/heartbeat.sh >/dev/null 2>&1; rc=$?
check "$([[ $rc -eq 1 && "$(pings "$PING")" == "0" ]] && echo 0 || echo 1)" "contêiner parado: não avisa 'tudo bem'"

reset_log; FAKE_HEALTH_RC=22 ./scripts/heartbeat.sh >/dev/null 2>&1; rc=$?
check "$([[ $rc -eq 1 && "$(pings "$PING")" == "0" ]] && echo 0 || echo 1)" "painel não responde pelo endereço público: não avisa"
reset_log; FAKE_HEALTH_BODY="<html>erro</html>" ./scripts/heartbeat.sh >/dev/null 2>&1; rc=$?
check "$([[ $rc -eq 1 && "$(pings "$PING")" == "0" ]] && echo 0 || echo 1)" "resposta diferente de 'ok': não avisa"

reset_log; HEARTBEAT_CHECK_PUBLIC=0 FAKE_HEALTH_RC=22 ./scripts/heartbeat.sh >/dev/null 2>&1; rc=$?
check "$([[ $rc -eq 0 && "$(pings "$PING")" == "1" ]] && echo 0 || echo 1)" "conferência pública desligada: ignora o endereço público"

reset_log; setenv HEARTBEAT_DISK_MAX_PERCENT -1; ./scripts/heartbeat.sh >/dev/null 2>&1; rc=$?
setenv HEARTBEAT_DISK_MAX_PERCENT 100
check "$([[ $rc -eq 1 && "$(pings "$PING")" == "0" ]] && echo 0 || echo 1)" "disco acima do limite: não avisa"

# o resultado vai para o painel (tela "Saúde do servidor"): JSON válido, sem o endereço do aviso
check "$([[ -e data/panel/heartbeat-status.json ]] && echo 1 || echo 0)" "sem a pasta do painel: não cria nada"
mkdir -p data/panel
./scripts/heartbeat.sh >/dev/null 2>&1
st="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["ok"], len(d["problemas"]), d["em"] > 0)' data/panel/heartbeat-status.json 2>&1)"
check "$([[ "$st" == "True 0 True" ]] && echo 0 || echo 1)" "grava para o painel: tudo certo ($st)"
FAKE_PANEL='tru"e \ starting' ./scripts/heartbeat.sh >/dev/null 2>&1
st="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["ok"], d["problemas"][0])' data/panel/heartbeat-status.json 2>&1)"
check "$([[ "$st" == 'False rgconnect-panel: tru"e \ starting' ]] && echo 0 || echo 1)" "grava a falha com aspas e barra num JSON válido ($st)"
check "$(grep -q 'segredo-do-ping' data/panel/heartbeat-status.json && echo 1 || echo 0)" "o arquivo do painel não tem o endereço do aviso"
check "$(compgen -G "data/panel/.heartbeat-status.*" >/dev/null && echo 1 || echo 0)" "não deixa arquivo temporário"
rm -rf data/panel

setenv HEARTBEAT_FAIL_URL "$FAILPING"
reset_log; FAKE_PANEL="ausente" ./scripts/heartbeat.sh >/dev/null 2>&1
check "$([[ "$(pings "$FAILPING")" == "1" && "$(pings "$PING")" == "0" ]] && echo 0 || echo 1)" "com HEARTBEAT_FAIL_URL: avisa a falha"

out="$(FAKE_PING_RC=22 ./scripts/heartbeat.sh 2>&1)"; rc=$?
check "$([[ $rc -eq 1 ]] && echo 0 || echo 1)" "se o aviso não chega ao serviço: código 1"
check "$(grep -q 'segredo-do-ping' <<<"$out" && echo 1 || echo 0)" "mensagem de erro do aviso não mostra o token"
setenv HEARTBEAT_FAIL_URL ""

# ======================================= aviso do backup.sh ==========================================================
echo "-- aviso do backup"
mkdir -p data/headscale data/panel; echo x > data/headscale/db.sqlite; echo y > data/panel/rgconnect.sqlite
setenv BACKUP_HEARTBEAT_URL "$PING"
reset_log
./scripts/backup.sh >/dev/null 2>&1; rc=$?
check "$([[ $rc -eq 0 && "$(pings "$PING")" == "1" ]] && echo 0 || echo 1)" "backup local bem-sucedido avisa o monitoramento"
estado="$(cat data/panel/backup-status.json 2>/dev/null)"
check "$(python3 -c 'import json,sys,time; j=json.loads(sys.argv[1]); assert abs(j["local"]-time.time())<120 and j["externo"]=="desligado" and j["externoEm"]==0' "$estado" 2>/dev/null && echo 0 || echo 1)" "backup conta ao painel quando foi (sem cópia externa)"
check "$([[ "$(stat -c %a data/panel/backup-status.json)" == "644" ]] && ! ls data/panel/.backup-status.* >/dev/null 2>&1 && echo 0 || echo 1)" "estado do backup legível pelo painel e sem arquivo temporário sobrando"

# envio externo configurado mas inacessível: o backup local existe (exit 0), mas NÃO avisa 'tudo bem'; avisa a falha
age-keygen -o "$W/chave.txt" 2>/dev/null; RECIP="$(age-keygen -y "$W/chave.txt")"
SEGREDO="$(grep '^AGE-SECRET-KEY-' "$W/chave.txt")"   # o valor da chave privada (o texto de ajuda também cita "AGE-SECRET-KEY")
setenv BACKUP_REMOTE "nuvem:/proc/inacessivel/rgconnect"; setenv BACKUP_AGE_RECIPIENT "$RECIP"
setenv BACKUP_HEARTBEAT_FAIL_URL "$FAILPING"
reset_log
./scripts/backup.sh >/dev/null 2>&1; rc=$?
check "$([[ $rc -eq 0 ]] && echo 0 || echo 1)" "envio externo falhou: o backup local não derruba quem chamou (atualizar.sh)"
check "$([[ "$(pings "$PING")" == "0" && "$(pings "$FAILPING")" == "1" ]] && echo 0 || echo 1)" "envio externo falhou: não avisa 'tudo bem' e avisa a falha"
check "$(grep -q '"externo":"falhou"' data/panel/backup-status.json && echo 0 || echo 1)" "envio externo falhou: o painel fica sabendo"
check "$(grep -q "$SEGREDO" data/panel/backup-status.json && echo 1 || echo 0)" "estado do backup não leva segredo"

# ======================================= monitor-configurar.sh ======================================================
echo "-- monitor-configurar"
cp "$ROOT"/.env.example .env; setenv VPN_HOST painel.teste; setenv HEARTBEAT_DISK_MAX_PERCENT 100
rm -f "$W"/cron/*
reset_log
saida="$(printf '%s\n%s\n%s\nS\n' "$PING" "$FAILPING" "https://ping.test/backup-abc" | CRON_DIR="$W/cron" ./scripts/monitor-configurar.sh 2>&1)"; rc=$?
check "$rc" "configurar: termina com sucesso"
check "$(grep -q "^HEARTBEAT_URL=$PING\$" .env && echo 0 || echo 1)" "configurar: grava HEARTBEAT_URL no .env"
check "$(grep -q "^HEARTBEAT_FAIL_URL=$FAILPING\$" .env && echo 0 || echo 1)" "configurar: grava HEARTBEAT_FAIL_URL"
check "$(grep -q '^BACKUP_HEARTBEAT_URL=https://ping.test/backup-abc$' .env && echo 0 || echo 1)" "configurar: grava BACKUP_HEARTBEAT_URL"
check "$(grep -q "$W/repo/scripts/heartbeat.sh" "$W/cron/rgconnect-heartbeat" && echo 0 || echo 1)" "configurar: agenda o heartbeat com o caminho certo"
check "$(grep -q '^\*/5 \* \* \* \* root' "$W/cron/rgconnect-heartbeat" && echo 0 || echo 1)" "configurar: heartbeat a cada 5 minutos"
check "$(grep -q '^0 3 \* \* \* root' "$W/cron/rgconnect-backup" && echo 0 || echo 1)" "configurar: agenda o backup às 3h"
check "$([[ "$(pings "$PING")" == "1" ]] && echo 0 || echo 1)" "configurar: testou o aviso de verdade"
check "$(grep -q 'segredo-do-ping' <<<"$saida" && echo 1 || echo 0)" "configurar: a saída não repete o token"
check "$([[ "$(stat -c %a .env)" == "600" ]] && echo 0 || echo 1)" "configurar: .env com permissão 600"

printf 'ftp://x\n\n\n' | CRON_DIR="$W/cron" ./scripts/monitor-configurar.sh >/dev/null 2>&1; rc=$?
check "$([[ $rc -ne 0 ]] && echo 0 || echo 1)" "configurar: endereço inválido é recusado"
cp "$ROOT"/.env.example .env; rm -f "$W"/cron/*
printf '\n\n\n' | CRON_DIR="$W/cron" ./scripts/monitor-configurar.sh >/dev/null 2>&1; rc=$?
check "$([[ $rc -ne 0 && -z "$(ls -A "$W/cron")" ]] && echo 0 || echo 1)" "configurar: sem nenhum endereço, não configura nada"

# ======================================= backup-verificar.sh ========================================================
echo "-- backup-verificar"
cp "$ROOT"/.env.example .env; setenv BACKUP_REMOTE "nuvem:$W/remoto"
cat > "$W/mk.py" <<'EOS'
import sqlite3, sys
c = sqlite3.connect(sys.argv[1]); c.execute("create table t (a text)"); c.execute("insert into t values ('x')"); c.commit(); c.close()
EOS
# mk_backup NOME [sem-noise] [db-corrompido] [env-sem-api]  -> cria o backup criptografado no destino
mk_backup() {
  local name="$1"; shift
  local d="$W/conteudo"; rm -rf "$d"; mkdir -p "$d/data/headscale" "$d/data/panel"
  python3 "$W/mk.py" "$d/data/headscale/db.sqlite"; python3 "$W/mk.py" "$d/data/panel/rgconnect.sqlite"
  head -c 4096 /dev/urandom > "$d/data/headscale/noise_private.key"
  printf 'ADMIN_PASSWORD=a\nSESSION_SECRET=b\nHEADSCALE_API_KEY=c\n' > "$d/.env"
  for opt in "$@"; do
    case "$opt" in
      sem-noise) rm "$d/data/headscale/noise_private.key" ;;
      db-corrompido) head -c 8192 /dev/urandom > "$d/data/panel/rgconnect.sqlite" ;;
      env-sem-api) printf 'ADMIN_PASSWORD=a\nSESSION_SECRET=b\n' > "$d/.env" ;;
    esac
  done
  tar -czf "$W/b.tar.gz" -C "$d" .env data
  age -r "$RECIP" -o "$W/remoto/$name" "$W/b.tar.gz"
}
agora() { date +%Y%m%d-%H%M%S; }
limpa_remoto() { rm -f "$W"/remoto/*; }
verifica() { ./scripts/backup-verificar.sh "$@" 2>&1; }

limpa_remoto; mk_backup "rgconnect-$(agora).tar.gz.age"
rm -f backups/.ultima-verificacao
out="$(AGE_IDENTITY="$W/chave.txt" verifica)"; rc=$?
check "$rc" "completo (chave em arquivo): backup íntegro passa"
check "$([[ -s backups/.ultima-verificacao ]] && echo 0 || echo 1)" "completo: registra o horário da verificação"
check "$(grep -q 'contém data/headscale/noise_private.key' <<<"$out" && echo 0 || echo 1)" "completo: conferiu o conteúdo (chaves do Headscale)"
check "$(grep -qF "$SEGREDO" <<<"$out" && echo 1 || echo 0)" "completo: a chave privada nunca aparece na saída"
check "$([[ -z "$(ls -A "$W/tmpdir")" ]] && echo 0 || echo 1)" "completo: a pasta temporária foi apagada"

rm -f backups/.ultima-verificacao
out="$(printf '%s\n' "$(cat "$W/chave.txt")" | ./scripts/backup-verificar.sh 2>&1)"; rc=$?
check "$rc" "completo (chave colada, sem arquivo): passa"
check "$(grep -qF "$SEGREDO" <<<"$out" && echo 1 || echo 0)" "chave colada: não é repetida na saída"

age-keygen -o "$W/errada.txt" 2>/dev/null
out="$(AGE_IDENTITY="$W/errada.txt" verifica)"; rc=$?
check "$([[ $rc -eq 1 ]] && grep -q 'chave errada ou arquivo corrompido' <<<"$out" && echo 0 || echo 1)" "chave errada: recusa com mensagem clara"

rm -f backups/.ultima-verificacao
out="$(verifica --sem-chave)"; rc=$?
check "$rc" "rápido (--sem-chave): passa sem precisar da chave"
check "$([[ ! -e backups/.ultima-verificacao ]] && echo 0 || echo 1)" "rápido: não registra como verificação completa"

# recência: só existe um backup, de 10 dias atrás
limpa_remoto; mk_backup "rgconnect-$(date -d '10 days ago' +%Y%m%d-%H%M%S).tar.gz.age"
AGE_IDENTITY="$W/chave.txt" verifica >/dev/null; rc1=$?
verifica --sem-chave >/dev/null; rc2=$?
check "$([[ $rc1 -eq 1 && $rc2 -eq 1 ]] && echo 0 || echo 1)" "backup antigo demais (10 dias): os dois modos falham"
BACKUP_MAX_AGE_DAYS=30 verifica --sem-chave >/dev/null; rc=$?
check "$rc" "BACKUP_MAX_AGE_DAYS=30 aceita o de 10 dias"

# escolhe o mais recente quando há vários
limpa_remoto; mk_backup "rgconnect-$(date -d '20 days ago' +%Y%m%d-%H%M%S).tar.gz.age"; mk_backup "rgconnect-$(agora).tar.gz.age"
out="$(AGE_IDENTITY="$W/chave.txt" verifica)"; rc=$?
check "$([[ $rc -eq 0 ]] && echo 0 || echo 1)" "com vários backups, verifica o mais recente"

# arquivo corrompido: o completo detecta, o rápido (que não abre) não
limpa_remoto; mk_backup "rgconnect-$(agora).tar.gz.age"
f="$(ls "$W"/remoto/*.age)"; size="$(stat -c %s "$f")"
dd if=/dev/urandom of="$f" bs=1 seek=$((size - 40)) count=32 conv=notrunc 2>/dev/null
out="$(AGE_IDENTITY="$W/chave.txt" verifica)"; rc=$?
check "$([[ $rc -eq 1 ]] && echo 0 || echo 1)" "arquivo corrompido: o modo completo detecta"
verifica --sem-chave >/dev/null; rc=$?
check "$rc" "arquivo corrompido: o rápido não abre o arquivo, então não detecta (por isso existe o completo)"

# conteúdo incompleto ou banco ruim
limpa_remoto; mk_backup "rgconnect-$(agora).tar.gz.age" sem-noise
out="$(AGE_IDENTITY="$W/chave.txt" verifica)"; rc=$?
check "$([[ $rc -eq 1 ]] && grep -q 'falta data/headscale/noise_private.key' <<<"$out" && echo 0 || echo 1)" "falta a chave do Headscale: reprova e diz qual"
limpa_remoto; mk_backup "rgconnect-$(agora).tar.gz.age" db-corrompido
out="$(AGE_IDENTITY="$W/chave.txt" verifica)"; rc=$?
check "$([[ $rc -eq 1 ]] && grep -q 'banco data/panel/rgconnect.sqlite com problema' <<<"$out" && echo 0 || echo 1)" "banco SQLite corrompido: reprova"
limpa_remoto; mk_backup "rgconnect-$(agora).tar.gz.age" env-sem-api
out="$(AGE_IDENTITY="$W/chave.txt" verifica)"; rc=$?
check "$([[ $rc -eq 1 ]] && grep -q 'sem HEADSCALE_API_KEY' <<<"$out" && echo 0 || echo 1)" ".env do backup sem HEADSCALE_API_KEY: reprova"
check "$(grep -q 'ADMIN_PASSWORD=' <<<"$out" && echo 1 || echo 0)" ".env: nenhum valor de segredo aparece na saída"

# destino vazio, sem configuração, arquivo que não é age
limpa_remoto
verifica --sem-chave >/dev/null; rc=$?
check "$([[ $rc -eq 1 ]] && echo 0 || echo 1)" "destino sem nenhum backup: reprova"
setenv BACKUP_REMOTE ""
verifica --sem-chave >/dev/null; rc=$?
check "$([[ $rc -eq 2 ]] && echo 0 || echo 1)" "sem BACKUP_REMOTE e sem arquivo local: código 2"
setenv BACKUP_REMOTE "nuvem:$W/remoto"
echo "texto qualquer, não é age" > "$W/remoto/rgconnect-$(agora).tar.gz.age"
verifica --sem-chave >/dev/null; rc=$?
check "$([[ $rc -eq 1 ]] && echo 0 || echo 1)" "arquivo que não é age (e é minúsculo): reprova"

# arquivo local
limpa_remoto; mk_backup "rgconnect-$(agora).tar.gz.age"
cp "$W"/remoto/*.age "$W/rgconnect-local.tar.gz.age"
setenv BACKUP_REMOTE ""
cp "$W/rgconnect-local.tar.gz.age" "$W/rgconnect-$(date +%Y%m%d-%H%M%S).tar.gz.age"
loc="$(ls "$W"/rgconnect-2*.tar.gz.age | head -n1)"
AGE_IDENTITY="$W/chave.txt" verifica "$loc" >/dev/null; rc=$?
check "$rc" "arquivo local informado: verifica sem precisar do destino"

echo
if [[ $fails -eq 0 ]]; then echo "TODOS OS TESTES PASSARAM"; else echo "$fails FALHA(S)"; exit 1; fi

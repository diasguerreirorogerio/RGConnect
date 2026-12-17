#!/usr/bin/env bash
# Testa a seção "Avisos e agendamentos" do diagnostico.sh e a idade do último backup, com docker, ss, curl, openssl,
# systemctl e crontab falsos. Não precisa de root.   Uso: ./scripts/testes/diagnostico.test.sh
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fails=0
check() { if [[ "$1" == "0" ]]; then echo "ok   $2"; else echo "FAIL $2"; fails=$((fails + 1)); fi; }

W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
mkdir -p "$W/repo/scripts" "$W/repo/backups" "$W/bin" "$W/cron"
cp "$ROOT/scripts/diagnostico.sh" "$W/repo/scripts/"
cp "$ROOT/.env.example" "$W/repo/.env"
chmod 600 "$W/repo/.env"
cd "$W/repo" || exit 1

# ---- comandos falsos: nada de rede nem de Docker de verdade ----------------------------------------------------------
for c in docker ss openssl getent; do printf '#!/usr/bin/env bash\nexit 1\n' > "$W/bin/$c"; done
printf '#!/usr/bin/env bash\necho "000 1"\n' > "$W/bin/curl"
cat > "$W/bin/systemctl" <<'EOS'
#!/usr/bin/env bash
case "$1" in
  cat) [[ "$2" == "cron.service" && "${FAKE_CRON:-ativo}" != "sem" ]] ;;
  is-active) [[ "${FAKE_CRON:-ativo}" == "ativo" ]] ;;
  *) exit 1 ;;
esac
EOS
cat > "$W/bin/crontab" <<'EOS'
#!/usr/bin/env bash
[[ -n "${FAKE_CRONTAB:-}" ]] || { echo "no crontab for root" >&2; exit 1; }
printf '%s\n' "$FAKE_CRONTAB"
EOS
chmod +x "$W"/bin/*
export PATH="$W/bin:$PATH" CRON_DIR="$W/cron"
unset FAKE_CRON FAKE_CRONTAB

setenv() { if grep -q "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else echo "$1=$2" >> .env; fi; }
diag() { ./scripts/diagnostico.sh 2>&1 | sed 's/\x1b\[[0-9;]*m//g'; }
tem() { grep -qF -- "$2" <<<"$1" && echo 0 || echo 1; }       # tem SAÍDA TEXTO -> 0 se a saída contém o texto
nao_tem() { grep -qF -- "$2" <<<"$1" && echo 1 || echo 0; }

# ======================================= agendamento do backup ======================================================
echo "-- cron do backup"
out="$(diag)"
check "$(tem "$out" "FALHA  o backup diário não está agendado no cron")" "sem cron: avisa que o backup não está agendado"
check "$(tem "$out" "/etc/cron.d/rgconnect-backup")" "sem cron: mostra o comando para agendar"
check "$(tem "$out" "OK     serviço cron rodando")" "serviço cron ativo: OK"

printf '# RGConnect: backup diário\n# 0 3 * * * root /opt/rgconnect/scripts/backup.sh\n' > "$W/cron/rgconnect-backup"
out="$(diag)"
check "$(tem "$out" "o backup diário não está agendado")" "linha do backup comentada não conta como agendada"

printf '# RGConnect: backup diário\n0 3 * * * root /opt/rgconnect/scripts/backup.sh >/dev/null 2>&1\n' > "$W/cron/rgconnect-backup"
out="$(diag)"
check "$(tem "$out" "OK     backup diário agendado no cron")" "arquivo em /etc/cron.d: agendado"
check "$(nao_tem "$out" "não está agendado")" "arquivo em /etc/cron.d: sem falha de agendamento"

rm -f "$W/cron/rgconnect-backup"
out="$(FAKE_CRONTAB='0 3 * * * /opt/rgconnect/scripts/backup.sh' diag)"
check "$(tem "$out" "OK     backup diário agendado no cron")" "crontab do root também conta"

printf '0 3 * * * root /opt/rgconnect/scripts/backup.sh\n' > "$W/cron/rgconnect-backup"
out="$(FAKE_CRON=parado diag)"
check "$(tem "$out" "FALHA  o serviço cron está parado")" "serviço cron parado: falha"
check "$(tem "$out" "sudo systemctl enable --now cron")" "serviço cron parado: mostra como ligar"
out="$(FAKE_CRON=sem diag)"
check "$(nao_tem "$out" "serviço cron")" "sem unidade cron no systemd: não opina sobre o serviço"

# ======================================= idade do último backup =====================================================
echo "-- último backup"
touch backups/rgconnect-20260101-030000.tar.gz
out="$(diag)"
check "$(tem "$out" "OK     último backup: backups/rgconnect-20260101-030000.tar.gz (há 0h)")" "backup recente: OK com a idade"
touch -d '3 days ago' backups/rgconnect-20260101-030000.tar.gz
out="$(diag)"
check "$(tem "$out" "FALHA  último backup local há 72h")" "backup de 3 dias: falha dizendo que o diário não roda"
rm -f backups/*.tar.gz
out="$(diag)"
check "$(tem "$out" "nenhum backup ainda")" "sem backup: avisa"

# ======================================= heartbeat ==================================================================
echo "-- heartbeat"
setenv HEARTBEAT_URL "https://ping.test/segredo"
out="$(diag)"
check "$(tem "$out" "FALHA  HEARTBEAT_URL configurado, mas o heartbeat não está agendado")" "heartbeat configurado sem cron: falha"
check "$(nao_tem "$out" "ping.test/segredo")" "não mostra o endereço do heartbeat (tem token)"
printf '*/5 * * * * root /opt/rgconnect/scripts/heartbeat.sh >/dev/null 2>&1\n' > "$W/cron/rgconnect-heartbeat"
out="$(diag)"
check "$(tem "$out" "OK     heartbeat agendado no cron")" "heartbeat agendado: OK"
setenv HEARTBEAT_URL ""

# ======================================= canais de aviso ============================================================
echo "-- canais de aviso"
out="$(diag)"
check "$(tem "$out" "nenhum canal de aviso (Telegram ou WhatsApp)")" "sem Telegram nem WhatsApp: avisa"

setenv TELEGRAM_BOT_TOKEN "123:abc"
out="$(diag)"
check "$(tem "$out" "FALHA  Telegram pela metade")" "Telegram sem chat id: falha"
setenv TELEGRAM_CHAT_ID "42"
out="$(diag)"
check "$(tem "$out" "OK     avisos pelo Telegram configurados")" "Telegram completo: OK"
check "$(nao_tem "$out" "123:abc")" "não mostra o token do Telegram"

setenv WHATSAPP_PROVIDER "callmebot"
setenv WHATSAPP_PHONE "62999"
out="$(diag)"
check "$(tem "$out" "FALHA  WhatsApp configurado pela metade: falta WHATSAPP_PHONE com DDI e DDD WHATSAPP_API_KEY")" "WhatsApp incompleto: diz o que falta"
setenv WHATSAPP_PHONE "5562999998888"
setenv WHATSAPP_API_KEY "chave-zap-secreta"
out="$(diag)"
check "$(tem "$out" "OK     avisos pelo WhatsApp configurados (callmebot)")" "CallMeBot completo: OK"
check "$(nao_tem "$out" "chave-zap-secreta")" "não mostra a chave do WhatsApp"

setenv WHATSAPP_PROVIDER "Evolution"
out="$(diag)"
check "$(tem "$out" "falta WHATSAPP_API_URL com http(s):// WHATSAPP_INSTANCE")" "Evolution sem URL e instância: diz o que falta"
setenv WHATSAPP_API_URL "http://host.docker.internal:8080"
setenv WHATSAPP_INSTANCE "suporte"
out="$(diag)"
check "$(tem "$out" "OK     avisos pelo WhatsApp configurados (evolution)")" "Evolution completo: OK"

setenv WHATSAPP_PROVIDER "zap"
out="$(diag)"
check "$(tem "$out" "WHATSAPP_PROVIDER válido (callmebot ou evolution)")" "provedor desconhecido: falha"

echo
if [[ $fails -eq 0 ]]; then echo "TODOS OS TESTES PASSARAM"; else echo "$fails FALHA(S)"; exit 1; fi

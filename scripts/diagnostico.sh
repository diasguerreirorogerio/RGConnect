#!/usr/bin/env bash
# Diagnóstico do RGConnect: confere containers, portas, DNS, certificados, Headscale e painel.
# Uso: sudo ./scripts/diagnostico.sh
# Cole a saída inteira quando pedir ajuda.
set -uo pipefail
cd "$(dirname "$0")/.."

ok=0; fail=0; warn=0
pass() { printf '  \033[32mOK\033[0m     %s\n' "$*"; ok=$((ok + 1)); }
bad()  { printf '  \033[31mFALHA\033[0m  %s\n' "$*"; fail=$((fail + 1)); }
note() { printf '  \033[33mATENÇÃO\033[0m %s\n' "$*"; warn=$((warn + 1)); }
hint() { printf '         -> %s\n' "$*"; }
section() { printf '\n== %s ==\n' "$*"; }

section "Configuração"
if [[ ! -f .env ]]; then
  bad ".env não encontrado"; hint "Rode sudo ./install.sh"; exit 1
fi
set -a; . ./.env; set +a
for v in PUBLIC_IP HS_HOST VPN_HOST ADMIN_PASSWORD SESSION_SECRET HEADSCALE_API_KEY; do
  if [[ -n "${!v:-}" ]]; then pass "$v definido"; else bad "$v vazio no .env"; fi
done
[[ "$(stat -c %a .env)" == "600" ]] && pass ".env com permissão 600" || note ".env deveria ter permissão 600 (chmod 600 .env)"
echo "  Versão do Headscale: ${HEADSCALE_VERSION:-0.29.7}"
echo "  Código: $(git log -1 --format='%h %cd' --date=short 2>/dev/null || echo 'sem git')"

section "Containers"
if ! command -v docker >/dev/null; then bad "Docker não instalado"; exit 1; fi
for svc in headscale panel caddy; do
  state="$(docker inspect -f '{{.State.Status}}{{if .State.Health}} ({{.State.Health.Status}}){{end}}' "rgconnect-$svc" 2>/dev/null)"
  if [[ "$state" == running* && "$state" != *unhealthy* ]]; then pass "$svc: $state"
  else bad "$svc: ${state:-não existe}"; hint "docker compose logs --tail=50 $svc"; fi
done
restarts="$(docker inspect -f '{{.Name}} {{.RestartCount}}' rgconnect-headscale rgconnect-panel rgconnect-caddy 2>/dev/null | awk '$2 > 3')"
[[ -z "$restarts" ]] || note "containers reiniciando muito: $restarts"

section "Portas no VPS"
for p in 80 443; do
  ss -ltnH "sport = :$p" | grep -q . && pass "TCP $p ouvindo" || bad "TCP $p não está ouvindo"
done
ss -lunH "sport = :3478" | grep -q . && pass "UDP 3478 (STUN) ouvindo" || bad "UDP 3478 (STUN) não está ouvindo"
ss -lunH "sport = :443" | grep -q . && pass "UDP 443 ouvindo" || note "UDP 443 não está ouvindo (HTTP/3 opcional)"
if command -v ufw >/dev/null && ufw status | grep -q 'Status: active'; then
  for r in 80/tcp 443/tcp 3478/udp; do
    ufw status | grep -q "^$r" && pass "ufw libera $r" || bad "ufw não libera $r";
  done
fi
note "o firewall do painel do provedor não dá para conferir daqui: libere 80/tcp, 443/tcp, 443/udp e 3478/udp"

section "DNS"
for h in "$HS_HOST" "$VPN_HOST"; do
  ip="$(getent ahostsv4 "$h" | awk 'NR==1 {print $1}')"
  if [[ "$ip" == "$PUBLIC_IP" ]]; then pass "$h -> $ip"
  else bad "$h resolve para '${ip:-nada}', esperado $PUBLIC_IP"; hint "confira PUBLIC_IP no .env e o DNS do VPS"; fi
done
if [[ -n "${VPN_HOST_LEGADO:-}" ]]; then
  note "endereços antigos ainda ativos: ${VPN_HOST_LEGADO} e ${HS_HOST_LEGADO:-}"
  hint "máquinas que entraram por eles continuam funcionando; reconecte-as no domínio novo quando puder (veja docs/OPERACAO.md)"
fi
case "$VPN_HOST" in *sslip.io) note "ainda usando sslip.io: o IP faz parte do endereço, e trocar de IP exige reconectar todas as máquinas"; hint "sudo ./scripts/dominio-configurar.sh" ;; esac

section "HTTPS e certificados"
for h in "$HS_HOST" "$VPN_HOST"; do
  out="$(curl -sS -o /dev/null -w '%{http_code} %{ssl_verify_result}' --max-time 15 "https://$h/health" 2>&1)"
  code="${out%% *}"; verify="${out##* }"
  if [[ "$code" == "200" && "$verify" == "0" ]]; then pass "https://$h/health responde com certificado válido"
  else
    bad "https://$h/health: $out"
    hint "primeiro acesso pode levar 1 minuto; veja: docker compose logs --tail=50 caddy"
    hint "o Let's Encrypt precisa acessar a porta 80 vinda da internet"
  fi
  exp="$(echo | openssl s_client -servername "$h" -connect "127.0.0.1:443" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)"
  [[ -n "$exp" ]] && echo "         certificado válido até: $exp"
done

section "Headscale"
if docker compose exec -T headscale headscale health >/dev/null 2>&1; then pass "headscale health"
else bad "headscale health falhou"; hint "docker compose logs --tail=50 headscale"; fi
users="$(docker compose exec -T headscale headscale users list -o json 2>/dev/null | grep -c '"name"')"
nodes="$(docker compose exec -T headscale headscale nodes list -o json 2>/dev/null | grep -c '"given_name"')"
echo "  redes (usuários): ${users:-?}   máquinas: ${nodes:-?}"
if docker compose exec -T headscale headscale policy get >/dev/null 2>&1; then pass "política de acesso carregada"
else note "política ainda não definida (o painel define ao iniciar)"; fi

section "Painel"
if docker compose exec -T panel wget -qO- http://headscale:8080/health >/dev/null 2>&1; then pass "painel alcança o Headscale"
else bad "painel não alcança o Headscale"; fi
code="$(docker compose exec -T panel wget -S -qO /dev/null --header "Authorization: Bearer ${HEADSCALE_API_KEY}" http://headscale:8080/api/v1/user 2>&1 | awk '/HTTP\// {print $2; exit}')"
if [[ "$code" == "200" ]]; then pass "chave de API do painel aceita pelo Headscale"
else bad "chave de API recusada (HTTP ${code:-?})"; hint "crie outra: docker compose exec headscale headscale apikeys create --expiration 3650d, grave em HEADSCALE_API_KEY no .env e rode docker compose up -d panel"; fi
if docker compose logs panel 2>/dev/null | grep -q 'sincronizadas com o Headscale'; then pass "painel sincronizou redes e política"
else note "painel ainda não sincronizou"; hint "docker compose logs --tail=50 panel"; fi
if docker compose exec -T panel sh -c 'touch /data/.teste && rm /data/.teste' 2>/dev/null; then pass "painel consegue gravar em /data"
else bad "painel não consegue gravar em /data"; hint "sudo chown -R 1000:1000 data/panel && docker compose restart panel"; fi
[[ -s panel/clients/windows/RGConnect.exe ]] && pass "app Windows disponível em https://$VPN_HOST/download/RGConnect.exe" || note "RGConnect.exe não encontrado"

section "Recursos"
echo "  disco livre: $(df -h . | awk 'NR==2 {print $4}')   memória disponível: $(free -h | awk '/Mem:/ {print $7}')"
last_backup="$(ls -1t backups/rgconnect-*.tar.gz 2>/dev/null | head -n1)"
[[ -n "$last_backup" ]] && pass "último backup: $last_backup" || note "nenhum backup ainda (sudo ./scripts/backup.sh)"
if [[ -n "${BACKUP_REMOTE:-}" ]]; then
  if [[ -f backups/.ultimo-externo ]]; then
    age_h=$(( ($(date +%s) - $(cat backups/.ultimo-externo)) / 3600 ))
    if [[ $age_h -le 48 ]]; then pass "backup externo para $BACKUP_REMOTE: último envio há ${age_h}h"
    else bad "último backup externo há ${age_h}h (mais de 2 dias)"; hint "sudo ./scripts/backup-externo.sh e veja o erro"; fi
  else note "backup externo configurado ($BACKUP_REMOTE), mas nenhum envio ainda"; hint "sudo ./scripts/backup-externo.sh"; fi
else note "backup externo não configurado: se o VPS morrer, as chaves do servidor se perdem"; hint "sudo ./scripts/backup-configurar.sh"; fi
if [[ -n "${BACKUP_REMOTE:-}" ]]; then
  if [[ -f backups/.ultima-verificacao ]]; then
    ver_d=$(( ($(date +%s) - $(cat backups/.ultima-verificacao)) / 86400 ))
    if [[ $ver_d -le 45 ]]; then pass "backup externo verificado (abre e tem tudo) há ${ver_d} dia(s)"
    else note "backup externo não é verificado há ${ver_d} dias"; hint "sudo ./scripts/backup-verificar.sh"; fi
  else note "o backup externo nunca foi verificado: um backup que não se sabe abrir é só esperança"; hint "sudo ./scripts/backup-verificar.sh"; fi
fi
if [[ -f backups/.ultimo-ensaio ]]; then
  ens_d=$(( ($(date +%s) - $(cat backups/.ultimo-ensaio)) / 86400 ))
  if [[ $ens_d -le 120 ]]; then pass "ensaio de restauração (sobe uma cópia a partir do backup) há ${ens_d} dia(s)"
  else note "o último ensaio de restauração foi há ${ens_d} dias"; hint "sudo ./scripts/backup-ensaio.sh (docs/ENSAIO-RESTAURACAO.md)"; fi
elif [[ -n "${BACKUP_REMOTE:-}" ]]; then note "a restauração nunca foi ensaiada: só um backup restaurado de verdade prova que funciona"; hint "sudo ./scripts/backup-ensaio.sh (docs/ENSAIO-RESTAURACAO.md)"; fi
if [[ -n "${HEARTBEAT_URL:-}" ]]; then pass "monitoramento externo configurado (avisa um serviço a cada 5 minutos)"
else note "sem monitoramento externo: se o VPS inteiro cair, ninguém avisa"; hint "sudo ./scripts/monitor-configurar.sh"; fi

printf '\nResumo: %d OK, %d atenção, %d falha(s)\n' "$ok" "$warn" "$fail"
[[ $fail -eq 0 ]]

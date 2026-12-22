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
# fora do backup: gravações da tela (7 dias, telas das lojas) e instaladores cadastrados (grandes, o administrador tem a origem)
tar -czf "$file" --exclude=data/panel/gravacoes --exclude=data/panel/instaladores .env data/headscale data/panel
docker compose start headscale panel >/dev/null
trap - EXIT

chmod 600 "$file"
find backups -name 'rgconnect-*.tar.gz' -mtime +"$KEEP_DAYS" -delete
echo "Backup criado: $file"

# Cópia para fora do VPS (criptografada), se configurada no .env. Uma falha aqui não apaga o backup local.
ok=1
externo=desligado
if grep -q '^BACKUP_REMOTE=.\+' .env 2>/dev/null; then
  externo=ok
  ./scripts/backup-externo.sh "$file" || { ok=0; externo=falhou; echo "AVISO: o backup local foi criado, mas o envio externo falhou." >&2; }
fi

# Conta ao painel como foi (ele não enxerga o cron do VPS): o resumo semanal mostra o último backup e se a cópia externa saiu.
# Sem segredo nenhum no arquivo; uma falha aqui não atrapalha o backup.
grava_estado() {
  local externo_em=0 tmp
  [[ -s backups/.ultimo-externo ]] && externo_em="$(tr -dc '0-9' < backups/.ultimo-externo)"
  [[ -d data/panel ]] || return 0
  tmp="$(mktemp data/panel/.backup-status.XXXXXX)" || return 0
  printf '{"local":%s,"externo":"%s","externoEm":%s}\n' "$(date +%s)" "$externo" "${externo_em:-0}" > "$tmp" \
    && chmod 644 "$tmp" && mv -f "$tmp" data/panel/backup-status.json || rm -f "$tmp"
}
grava_estado || true

# Aviso ao monitoramento externo (se configurado): só "tudo bem" quando o backup (e o envio externo, se houver) deu certo.
# Se o aviso parar de chegar, o serviço de monitoramento alerta você.
if [[ -f .env ]]; then
  # shellcheck source=scripts/lib-ping.sh
  . ./scripts/lib-ping.sh
  set -a; . ./.env; set +a
  if [[ $ok -eq 1 ]]; then ping_url "${BACKUP_HEARTBEAT_URL:-}" || true
  else ping_url "${BACKUP_HEARTBEAT_FAIL_URL:-}" || true; fi
fi
# O backup local existe: mesmo que o envio externo tenha falhado, não derruba quem chamou (atualizar.sh). A falha já foi avisada.
exit 0

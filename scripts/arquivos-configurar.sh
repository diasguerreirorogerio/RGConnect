#!/usr/bin/env bash
# Liga o recebimento de arquivos no servidor: o "Enviar arquivo..." do app RGConnect passa a funcionar para a VPS.
#
#   sudo ./scripts/arquivos-configurar.sh suporte        liga (ou atualiza), aceitando só a rede "suporte"
#   sudo ./scripts/arquivos-configurar.sh suporte,tecnicos   mais de uma rede, separadas por vírgula
#   sudo ./scripts/arquivos-configurar.sh --remover      desliga e tira o serviço
#
# O serviço (rgconnect-arquivos) escuta só no IP da VPN deste servidor, na porta 41680, e grava em
# /opt/rgconnect/arquivos-recebidos. Para mandar um arquivo daqui para uma máquina:  rgconnect-arquivos enviar ARQUIVO MAQUINA
# Para ver o nome das redes e das máquinas:  rgconnect-arquivos redes
#
# Backup do banco das lojas (app 1.24+): se o .env tem BACKUP_AGE_RECIPIENT (o do backup externo, scripts/backup-configurar.sh), o
# serviço também recebe o backup do banco das máquinas ligadas no painel e guarda já cifrado em /opt/rgconnect/backups-lojas.
# Depois ponha BACKUP_SERVIDOR_IP (o IP da VPN que este script mostra) no .env e rode: sudo docker compose up -d
#
# Faz cópia do que altera e volta atrás sozinho se o serviço não subir.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
ETC="${RGCONNECT_ETC:-/etc}"
UNIT_DIR="${RGCONNECT_UNIT_DIR:-/etc/systemd/system}"
BIN_DIR="${RGCONNECT_BIN_DIR:-/usr/local/bin}"
PASTA="${RGCONNECT_ARQUIVOS_PASTA:-/opt/rgconnect/arquivos-recebidos}"
BACKUP_PASTA="${RGCONNECT_BACKUP_PASTA:-/opt/rgconnect/backups-lojas}"
DOTENV="${RGCONNECT_DOTENV:-$ROOT/.env}"
ENV_FILE="$ETC/rgconnect-arquivos.env"
UNIT="$UNIT_DIR/rgconnect-arquivos.service"
LINK="$BIN_DIR/rgconnect-arquivos"
PORTA=41680

erro() { echo "Erro: $*" >&2; exit 1; }
[[ ${RGCONNECT_SEM_ROOT:-} == 1 || $EUID -eq 0 ]] || erro "rode com sudo."

ufw_ativo() { command -v ufw >/dev/null && grep -q '^Status: active' <<<"$(ufw status 2>/dev/null)"; }
firewall_abre() {
  if ufw_ativo; then
    ufw allow in on tailscale0 to any port "$PORTA" proto tcp comment 'RGConnect arquivos (so VPN)' >/dev/null
    echo "Firewall (ufw): porta $PORTA liberada só na interface da VPN (tailscale0)."
  fi
}
firewall_fecha() {
  if ufw_ativo; then
    ufw delete allow in on tailscale0 to any port "$PORTA" proto tcp >/dev/null 2>&1 || true
  fi
}

if [[ "${1:-}" == "--remover" ]]; then
  systemctl disable --now rgconnect-arquivos >/dev/null 2>&1 || true
  rm -f "$UNIT" "$ENV_FILE"
  [[ -L "$LINK" ]] && rm -f "$LINK"
  systemctl daemon-reload
  firewall_fecha
  echo "Recebimento de arquivos desligado. Os arquivos já recebidos continuam em $PASTA."
  exit 0
fi

REDES="${1:-}"
[[ -n "$REDES" ]] || { sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 1; }
[[ "$REDES" =~ ^[A-Za-z0-9._-]+(,[A-Za-z0-9._-]+)*$ ]] || erro "nome de rede inválido: $REDES (use letras, números, ponto, hífen e sublinhado, separados por vírgula)."
command -v python3 >/dev/null || erro "falta o python3 (apt install python3)."
command -v tailscale >/dev/null || erro "falta o tailscale neste servidor."
command -v systemctl >/dev/null || erro "falta o systemd."
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)' || erro "o python3 precisa ser 3.8 ou mais novo."
IP="$(tailscale ip -4 2>/dev/null | head -n1 || true)"
[[ -n "$IP" ]] || erro "a VPN deste servidor não está conectada (tailscale ip -4 não devolveu nada)."
# chave pública do backup externo: com ela, recebe também o backup do banco das lojas (cifrado com age)
AGE_KEY=""
if [[ -f "$DOTENV" ]]; then
  AGE_KEY="$(sed -n 's/^BACKUP_AGE_RECIPIENT=//p' "$DOTENV" | tail -n1 | tr -d '"'"'"' \r')"
fi
if [[ -n "$AGE_KEY" ]]; then
  [[ "$AGE_KEY" =~ ^age1[a-z0-9]{20,}$ ]] || erro "BACKUP_AGE_RECIPIENT do .env não parece uma chave pública age (age1...)."
  command -v age >/dev/null || erro "falta o age para cifrar o backup do banco das lojas (apt install age)."
fi

# cópias do que já existe, para voltar atrás
BAK="$(mktemp -d)"
trap 'rm -rf "$BAK"' EXIT
for f in "$ENV_FILE" "$UNIT"; do [[ -e "$f" ]] && cp -p "$f" "$BAK/$(basename "$f")"; done
LINK_ANTES="$(readlink "$LINK" 2>/dev/null || true)"
volta() {
  echo "Algo falhou: voltando como estava." >&2
  systemctl stop rgconnect-arquivos >/dev/null 2>&1 || true
  for f in "$ENV_FILE" "$UNIT"; do
    if [[ -e "$BAK/$(basename "$f")" ]]; then cp -p "$BAK/$(basename "$f")" "$f"; else rm -f "$f"; fi
  done
  if [[ -n "$LINK_ANTES" ]]; then ln -sfn "$LINK_ANTES" "$LINK"; else rm -f "$LINK"; fi
  systemctl daemon-reload || true
  if [[ -e "$BAK/rgconnect-arquivos.service" ]]; then systemctl restart rgconnect-arquivos >/dev/null 2>&1 || true
  else systemctl disable rgconnect-arquivos >/dev/null 2>&1 || true; fi
  exit 1
}

mkdir -p "$PASTA" "$BACKUP_PASTA"
chmod 750 "$PASTA"
chmod 700 "$BACKUP_PASTA"
umask 077
printf '# RGConnect: recebimento de arquivos pela VPN (scripts/arquivos-configurar.sh)\nRGCONNECT_ARQUIVOS_REDES=%s\nRGCONNECT_ARQUIVOS_PASTA=%s\nRGCONNECT_BACKUP_AGE=%s\nRGCONNECT_BACKUP_PASTA=%s\n' \
  "$REDES" "$PASTA" "$AGE_KEY" "$BACKUP_PASTA" > "$ENV_FILE.novo" || volta
mv "$ENV_FILE.novo" "$ENV_FILE" || volta
umask 022
cat > "$UNIT.novo" <<UNIT || volta
[Unit]
Description=RGConnect: recebe arquivos pela VPN (porta $PORTA, so no IP da VPN)
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
EnvironmentFile=$ENV_FILE
ExecStart=/usr/bin/env python3 $ROOT/scripts/rgconnect-arquivos.py receber
Restart=always
RestartSec=15
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=$PASTA $BACKUP_PASTA -/run/tailscale
UMask=0027

[Install]
WantedBy=multi-user.target
UNIT
mv "$UNIT.novo" "$UNIT" || volta
ln -sfn "$ROOT/scripts/rgconnect-arquivos.py" "$LINK" || volta

systemctl daemon-reload || volta
systemctl enable rgconnect-arquivos >/dev/null 2>&1 || volta
systemctl restart rgconnect-arquivos || volta
sleep "${RGCONNECT_ESPERA:-3}"
systemctl is-active --quiet rgconnect-arquivos || { journalctl -u rgconnect-arquivos -n 20 --no-pager >&2 2>/dev/null || true; volta; }
firewall_abre

echo "Pronto: o servidor recebe arquivos em $IP:$PORTA, só da(s) rede(s): $REDES."
echo "Os arquivos caem em $PASTA. Registro: journalctl -u rgconnect-arquivos"
echo "Para mandar daqui para uma máquina:  rgconnect-arquivos enviar ARQUIVO MAQUINA   (nomes: rgconnect-arquivos redes)"
if [[ -n "$AGE_KEY" ]]; then
  echo "Backup do banco das lojas: ligado neste serviço, cifrado com a chave age do backup externo, em $BACKUP_PASTA (7 por máquina)."
  if ! grep -q "^BACKUP_SERVIDOR_IP=$IP\$" "$DOTENV" 2>/dev/null; then
    echo "Para o painel usar: ponha BACKUP_SERVIDOR_IP=$IP no .env e rode: sudo docker compose up -d"
  fi
else
  echo "Backup do banco das lojas: desligado (falta BACKUP_AGE_RECIPIENT no .env; configure com sudo ./scripts/backup-configurar.sh e rode este script de novo)."
fi

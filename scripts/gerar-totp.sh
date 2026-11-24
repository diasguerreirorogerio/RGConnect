#!/usr/bin/env bash
# Gera um segredo para autenticação em dois fatores do painel e grava no .env.
# Depois de rodar, cadastre o segredo (ou o link otpauth) no Google Authenticator,
# Microsoft Authenticator, Authy etc. e reinicie o painel: docker compose up -d panel
set -euo pipefail
cd "$(dirname "$0")/.."

secret="$(head -c 20 /dev/urandom | base32 | tr -d '=')"
user="$(grep '^ADMIN_USER=' .env | cut -d= -f2)"
sed -i "s|^ADMIN_TOTP_SECRET=.*|ADMIN_TOTP_SECRET=${secret}|" .env

echo "Segredo: ${secret}"
echo "Link para o aplicativo autenticador:"
echo "otpauth://totp/RGConnect:${user:-admin}?secret=${secret}&issuer=RGConnect"
if command -v qrencode >/dev/null 2>&1; then
  qrencode -t ANSIUTF8 "otpauth://totp/RGConnect:${user:-admin}?secret=${secret}&issuer=RGConnect"
else
  echo "(Instale o qrencode para ver o QR code aqui: apt install qrencode)"
fi
echo
echo "Agora rode: docker compose up -d panel"

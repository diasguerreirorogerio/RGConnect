#!/usr/bin/env bash
# Atualiza o RGConnect: baixa o código novo do GitHub, faz backup e reinicia os serviços.
# Para trocar a versão do Headscale, edite HEADSCALE_VERSION no .env antes de rodar
# (leia as notas de versão: https://github.com/juanfont/headscale/releases).
set -euo pipefail
cd "$(dirname "$0")/.."

./scripts/backup.sh
git pull --ff-only
docker compose pull headscale caddy
docker compose up -d --build
docker compose ps

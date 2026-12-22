#!/usr/bin/env bash
# Atualiza o RGConnect: baixa o código novo do GitHub, faz backup e reinicia os serviços.
# Depois confere se o painel e o Headscale voltaram saudáveis. Se a versão nova não subir, volta sozinho para a anterior
# (as mudanças do banco são só aditivas, então a versão anterior abre o banco novo sem problema).
# Para trocar a versão do Headscale, edite HEADSCALE_VERSION no .env antes de rodar
# (leia as notas de versão: https://github.com/juanfont/headscale/releases).
set -euo pipefail
cd "$(dirname "$0")/.."

ESPERA="${ATUALIZAR_ESPERA:-180}"        # segundos para os dois ficarem saudáveis (o healthcheck roda a cada 30 s)
INTERVALO="${ATUALIZAR_INTERVALO:-5}"

saudavel() {
  local c
  for c in rgconnect-headscale rgconnect-panel; do
    [[ "$(docker inspect -f '{{.State.Running}} {{.State.Health.Status}}' "$c" 2>/dev/null || true)" == "true healthy" ]] || return 1
  done
}
espera_saude() {
  local fim=$((SECONDS + ESPERA))
  until saudavel; do
    (( SECONDS >= fim )) && return 1
    sleep "$INTERVALO"
  done
}
sobe() { docker compose pull headscale caddy && docker compose up -d --build; }

./scripts/backup.sh
antes="$(git rev-parse HEAD)"
git pull --ff-only
depois="$(git rev-parse HEAD)"
if [[ "$antes" == "$depois" ]]; then echo "O código já estava na versão mais nova ($(git log -1 --format='%h %s'))."
else echo "Código atualizado: $(git log -1 --format='%h %s' "$antes") -> $(git log -1 --format='%h %s')"; fi

sobe
docker compose ps
echo "Conferindo se o painel e o Headscale voltaram (até ${ESPERA}s)..."
if espera_saude; then
  echo "OK: painel e Headscale no ar e saudáveis."
  exit 0
fi

echo "FALHA: depois de ${ESPERA}s o painel ou o Headscale ainda não estão saudáveis." >&2
for c in rgconnect-headscale rgconnect-panel; do
  echo "  $c: $(docker inspect -f '{{.State.Status}}{{if .State.Health}} ({{.State.Health.Status}}){{end}}' "$c" 2>/dev/null || echo 'não existe')" >&2
done
echo "--- últimas linhas do log ---" >&2
docker compose logs --tail 30 panel headscale >&2 || true

if [[ "$antes" == "$depois" ]]; then
  echo "O código não mudou nesta atualização, então não há versão anterior para voltar. Rode ./scripts/diagnostico.sh." >&2
  exit 1
fi
echo "Voltando para a versão anterior ($(git log -1 --format='%h' "$antes"))..." >&2
# --keep: não apaga mudança local; se houver uma no caminho, o git recusa e nada é perdido
if ! git reset --keep "$antes"; then
  echo "Não consegui voltar o código (há mudança local em algum arquivo). Volte à mão: git reset --keep $antes" >&2
  exit 1
fi
sobe || true
if espera_saude; then
  echo "A versão anterior voltou e está no ar. A versão nova ($(git log -1 --format='%h' "$depois")) não foi aplicada:" >&2
  echo "mande a saída acima para quem cuida do RGConnect. Para tentar de novo depois: ./scripts/atualizar.sh" >&2
else
  echo "Nem a versão anterior ficou saudável: o problema não parece ser do código novo. Rode ./scripts/diagnostico.sh." >&2
fi
exit 1

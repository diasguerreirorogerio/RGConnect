#!/usr/bin/env bash
# Testa o atualizar.sh com um repositório git de verdade (origem local) e docker falso: atualiza quando a versão nova
# sobe saudável, volta sozinho para a anterior quando não sobe, e não mexe no código quando não havia nada novo.
# Não precisa de root.   Uso: ./scripts/testes/atualizar.test.sh
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fails=0
check() { if [[ "$1" == "0" ]]; then echo "ok   $2"; else echo "FAIL $2"; fails=$((fails + 1)); fi; }

W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
mkdir -p "$W/bin"
export GIT_AUTHOR_NAME=teste GIT_AUTHOR_EMAIL=teste@exemplo GIT_COMMITTER_NAME=teste GIT_COMMITTER_EMAIL=teste@exemplo

# origem com a versão 1 (atualizar.sh real + backup.sh falso que só registra)
git init -q --bare "$W/origem.git"
git clone -q "$W/origem.git" "$W/dev" 2>/dev/null
mkdir -p "$W/dev/scripts"
cp "$ROOT/scripts/atualizar.sh" "$W/dev/scripts/"
printf '#!/usr/bin/env bash\necho backup >> "%s/backup.log"\n' "$W" > "$W/dev/scripts/backup.sh"
chmod +x "$W/dev/scripts/"*.sh
echo 1 > "$W/dev/versao"
git -C "$W/dev" add -A && git -C "$W/dev" commit -qm v1 && git -C "$W/dev" push -q origin HEAD:main 2>/dev/null
V1="$(git -C "$W/dev" rev-parse HEAD)"

# docker falso: "saudável", a menos que o código no VPS esteja num commit listado em $W/ruins (ou tudo ruim com $W/tudo-ruim)
cat > "$W/bin/docker" <<EOS
#!/usr/bin/env bash
echo "\$*" >> "$W/docker.log"
if [[ "\$1" == "inspect" ]]; then
  head="\$(git -C "$W/vps" rev-parse HEAD)"
  if [[ -e "$W/tudo-ruim" ]] || grep -qx "\$head" "$W/ruins" 2>/dev/null; then echo "true unhealthy"; else echo "true healthy"; fi
  exit 0
fi
[[ "\$1 \$2" == "compose logs" ]] && echo "linha de log do painel"
exit 0
EOS
chmod +x "$W/bin/docker"
export PATH="$W/bin:$PATH" ATUALIZAR_ESPERA=1 ATUALIZAR_INTERVALO=0.2

nova_versao() {   # publica uma versão nova na origem e imprime o commit
  echo "$1" > "$W/dev/versao"; git -C "$W/dev" commit -qam "v$1"; git -C "$W/dev" push -q origin HEAD:main 2>/dev/null
  git -C "$W/dev" rev-parse HEAD
}
reset_logs() { rm -f "$W/docker.log" "$W/backup.log" "$W/tudo-ruim" "$W/ruins"; }

git clone -q -b main "$W/origem.git" "$W/vps" 2>/dev/null
cd "$W/vps" || exit 1

echo "-- nada novo, tudo saudável"
reset_logs
saida="$(./scripts/atualizar.sh 2>&1)"; rc=$?
check "$rc" "termina com sucesso"
check "$(grep -q 'já estava na versão mais nova' <<<"$saida" && echo 0 || echo 1)" "diz que não havia código novo"
check "$([[ -s "$W/backup.log" ]] && echo 0 || echo 1)" "faz o backup antes"
check "$(grep -q 'OK: painel e Headscale no ar' <<<"$saida" && echo 0 || echo 1)" "confere a saúde e diz que está no ar"

echo "-- versão nova saudável"
reset_logs
V2="$(nova_versao 2)"
saida="$(./scripts/atualizar.sh 2>&1)"; rc=$?
check "$rc" "termina com sucesso"
check "$([[ "$(git rev-parse HEAD)" == "$V2" ]] && echo 0 || echo 1)" "fica na versão nova"
check "$(grep -q 'Código atualizado: .* v1 -> .* v2' <<<"$saida" && echo 0 || echo 1)" "mostra de qual para qual versão"
check "$(grep -q '^compose up -d --build' "$W/docker.log" && echo 0 || echo 1)" "reconstrói e sobe os contêineres"

echo "-- versão nova não sobe: volta sozinho para a anterior"
reset_logs
V3="$(nova_versao 3)"; echo "$V3" > "$W/ruins"
saida="$(./scripts/atualizar.sh 2>&1)"; rc=$?
check "$([[ $rc -ne 0 ]] && echo 0 || echo 1)" "termina com erro (quem chamou fica sabendo)"
check "$([[ "$(git rev-parse HEAD)" == "$V2" ]] && echo 0 || echo 1)" "o código volta para a versão anterior"
check "$([[ "$(cat versao)" == "2" ]] && echo 0 || echo 1)" "os arquivos voltam junto"
check "$([[ "$(grep -c '^compose up -d --build' "$W/docker.log")" == "2" ]] && echo 0 || echo 1)" "sobe de novo com a versão anterior"
check "$(grep -q 'A versão anterior voltou e está no ar' <<<"$saida" && echo 0 || echo 1)" "diz que a anterior voltou"
check "$(grep -q 'linha de log do painel' <<<"$saida" && echo 0 || echo 1)" "mostra o log para o diagnóstico"
check "$(grep -q 'rgconnect-panel: ' <<<"$saida" && echo 0 || echo 1)" "mostra o estado de cada contêiner"

echo "-- a versão boa seguinte é aplicada normalmente depois"
reset_logs
V4="$(nova_versao 4)"
./scripts/atualizar.sh >/dev/null 2>&1; rc=$?
check "$rc" "atualiza de novo sem precisar de conserto à mão"
check "$([[ "$(git rev-parse HEAD)" == "$V4" ]] && echo 0 || echo 1)" "fica na versão 4"

echo "-- nada sobe, nem a anterior"
reset_logs
nova_versao 5 >/dev/null; touch "$W/tudo-ruim"
saida="$(./scripts/atualizar.sh 2>&1)"; rc=$?
check "$([[ $rc -ne 0 ]] && echo 0 || echo 1)" "termina com erro"
check "$(grep -q 'Nem a versão anterior ficou saudável' <<<"$saida" && echo 0 || echo 1)" "diz que o problema não parece ser do código novo"

echo "-- sem código novo e sem saúde: não mexe no código"
reset_logs
git pull -q --ff-only 2>/dev/null   # já na versão mais nova da origem
antes="$(git rev-parse HEAD)"; touch "$W/tudo-ruim"
saida="$(./scripts/atualizar.sh 2>&1)"; rc=$?
check "$([[ $rc -ne 0 ]] && echo 0 || echo 1)" "termina com erro"
check "$([[ "$(git rev-parse HEAD)" == "$antes" ]] && echo 0 || echo 1)" "não volta código nenhum"
check "$(grep -q 'não há versão anterior para voltar' <<<"$saida" && echo 0 || echo 1)" "explica e indica o diagnóstico"

echo "-- arquivo editado à mão no VPS que a versão nova também muda: para sem perder nada"
reset_logs
nova_versao 6 >/dev/null
antes="$(git rev-parse HEAD)"
echo "editado à mão" > versao
./scripts/atualizar.sh >/dev/null 2>&1; rc=$?
check "$([[ $rc -ne 0 ]] && echo 0 || echo 1)" "para com erro"
check "$([[ "$(cat versao)" == "editado à mão" ]] && echo 0 || echo 1)" "a edição local continua lá"
check "$([[ "$(git rev-parse HEAD)" == "$antes" ]] && echo 0 || echo 1)" "o código não muda"
check "$(grep -q '^compose up' "$W/docker.log" 2>/dev/null && echo 1 || echo 0)" "não reinicia nada"
: "$V1"

echo
if [[ $fails -eq 0 ]]; then echo "TODOS OS TESTES PASSARAM"; else echo "$fails FALHA(S)"; exit 1; fi

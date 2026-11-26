#!/usr/bin/env bash
# Testa scripts/dominio-configurar.sh (passar o RGConnect para um domínio próprio) com docker, curl e getent falsos.
# Se o Caddy estiver instalado, também confere que o arquivo de endereços antigos é uma configuração válida do Caddy.
# Uso: sudo ./scripts/testes/dominio.test.sh
set -uo pipefail
[[ $EUID -eq 0 ]] || { echo "Rode como root (sudo): o script testado exige root." >&2; exit 1; }
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fails=0
check() { if [[ "$1" == "0" ]]; then echo "ok   $2"; else echo "FAIL $2"; fails=$((fails + 1)); fi; }
yn() { if "$@"; then echo 0; else echo 1; fi; }

W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
mkdir -p "$W/repo/scripts" "$W/repo/caddy/sites" "$W/bin"
cp "$ROOT/scripts/dominio-configurar.sh" "$W/repo/scripts/"
cp "$ROOT/caddy/Caddyfile" "$W/repo/caddy/"
cp "$ROOT/caddy/sites/00-vazio.caddy" "$W/repo/caddy/sites/"
chmod +x "$W"/repo/scripts/*.sh
cd "$W/repo" || exit 1

IP=203.0.113.7
cat > .env.base <<EOF
PUBLIC_IP=$IP
HS_HOST=hs.$IP.sslip.io
VPN_HOST=vpn.$IP.sslip.io
ACME_EMAIL=teste@exemplo.com
ADMIN_PASSWORD='senha-super-secreta-do-teste'
SESSION_SECRET=segredo-de-sessao-do-teste
HS_HOST_LEGADO=
VPN_HOST_LEGADO=
EOF
novo_ambiente() { cp .env.base .env; chmod 600 .env; rm -f .env.antes-* caddy/sites/legado.caddy "$W/docker.log"; : > "$W/docker.log"; }

# ---- falsos ----------------------------------------------------------------------------------------------------------------
cat > "$W/bin/docker" <<EOS
#!/usr/bin/env bash
echo "\$*" >> "$W/docker.log"
exit 0
EOS
# DNS: FAKE_DNS="nome=ip nome2=ip"; FAKE_DNS6="nome=ip6"
cat > "$W/bin/getent" <<'EOS'
#!/usr/bin/env bash
kind="$1"; name="$2"
if [[ "$kind" == "ahostsv4" ]]; then
  for kv in $FAKE_DNS; do [[ "${kv%%=*}" == "$name" ]] && echo "${kv#*=}      STREAM $name"; done
elif [[ "$kind" == "ahostsv6" ]]; then
  for kv in $FAKE_DNS6; do [[ "${kv%%=*}" == "$name" ]] && echo "${kv#*=}      STREAM $name"; done
fi
exit 0
EOS
# curl: responde "ok" para os hosts em FAKE_OK_HOSTS (a URL é o último argumento)
cat > "$W/bin/curl" <<EOS
#!/usr/bin/env bash
for a in "\$@"; do url="\$a"; done
echo "\$*" >> "$W/curl.log"
host="\${url#https://}"; host="\${host%%/*}"
for h in \$FAKE_OK_HOSTS; do [[ "\$h" == "\$host" ]] && { printf 'ok'; exit 0; }; done
exit 22
EOS
chmod +x "$W/bin/docker" "$W/bin/getent" "$W/bin/curl"
export PATH="$W/bin:$PATH" DOMINIO_TENTATIVAS=2 DOMINIO_ESPERA_S=0

DOM=exemplo.com.br
export FAKE_DNS="vpn.$DOM=$IP hs.$DOM=$IP"
export FAKE_OK_HOSTS="vpn.$DOM vpn.$IP.sslip.io"
export FAKE_DNS6=""
run() { ./scripts/dominio-configurar.sh "$@" 2>&1; }

# ---------------------------------------------------------------------------------------------------------------------------
echo "-- entradas inválidas e DNS"
novo_ambiente; cp .env "$W/env.orig"
printf '\n\n' | run exemplo >/dev/null; rc=$?
check "$([[ $rc -eq 1 ]] && cmp -s .env "$W/env.orig" && echo 0 || echo 1)" "domínio sem ponto é recusado e o .env não muda"
printf '\n\n' | run 1.2.3.4.sslip.io >/dev/null; rc=$?
check "$([[ $rc -eq 1 ]] && cmp -s .env "$W/env.orig" && echo 0 || echo 1)" "endereço sslip.io é recusado"
printf '\n\n' | run 'exem plo.com.br' >/dev/null; rc=$?
check "$([[ $rc -eq 1 ]] && echo 0 || echo 1)" "nome com espaço é recusado"
out="$(printf '\n\n' | FAKE_DNS="" run $DOM)"; rc=$?
check "$([[ $rc -eq 1 ]] && cmp -s .env "$W/env.orig" && echo 0 || echo 1)" "DNS que não aponta para o VPS: recusa sem alterar nada"
check "$(grep -q "vpn.$DOM   ->  $IP" <<<"$out" && grep -q "hs.$DOM   ->  $IP" <<<"$out" && echo 0 || echo 1)" "DNS errado: explica os dois registros A a criar"
check "$([[ -z "$(ls .env.antes-* 2>/dev/null)" && ! -s "$W/docker.log" ]] && echo 0 || echo 1)" "DNS errado: nem backup nem docker foram tocados"
printf '\n\n' | FAKE_DNS="vpn.$DOM=198.51.100.9 hs.$DOM=$IP" run $DOM >/dev/null; rc=$?
check "$([[ $rc -eq 1 ]] && echo 0 || echo 1)" "um dos nomes apontando para outro IP: recusa"

# ---------------------------------------------------------------------------------------------------------------------------
echo "-- troca mantendo os endereços antigos (padrão)"
novo_ambiente; cp .env "$W/env.orig"; : > "$W/curl.log"
out="$(printf '\n\n' | run $DOM)"; rc=$?
check "$rc" "troca com sucesso (código 0)"
check "$(grep -q "^HS_HOST=hs.$DOM\$" .env && grep -q "^VPN_HOST=vpn.$DOM\$" .env && echo 0 || echo 1)" "HS_HOST e VPN_HOST passam para o domínio"
check "$(grep -q "^HS_HOST_LEGADO=hs.$IP.sslip.io\$" .env && grep -q "^VPN_HOST_LEGADO=vpn.$IP.sslip.io\$" .env && echo 0 || echo 1)" "os endereços antigos ficam registrados como legado"
bk="$(ls .env.antes-dominio-* 2>/dev/null | head -n1)"
check "$([[ -n "$bk" && "$(stat -c %a "$bk")" == "600" ]] && cmp -s "$bk" "$W/env.orig" && echo 0 || echo 1)" "cópia do .env anterior, idêntica e com permissão 600"
check "$([[ "$(stat -c %a .env)" == "600" ]] && echo 0 || echo 1)" ".env segue com permissão 600"
check "$(grep -q "^ADMIN_PASSWORD='senha-super-secreta-do-teste'\$" .env && grep -q '^SESSION_SECRET=segredo-de-sessao-do-teste$' .env && echo 0 || echo 1)" "os segredos do .env ficam intactos"
check "$(grep -q 'senha-super-secreta\|segredo-de-sessao' <<<"$out" && echo 1 || echo 0)" "a saída nunca mostra segredos"
leg=caddy/sites/legado.caddy
check "$([[ -f $leg ]] && grep -q "^hs.$IP.sslip.io {" $leg && grep -q "^vpn.$IP.sslip.io {" $leg && grep -q "^http://hs.$IP.sslip.io {" $leg && echo 0 || echo 1)" "o arquivo do Caddy tem os três blocos dos endereços antigos"
check "$(grep -q 'reverse_proxy headscale:8080' $leg && grep -q 'reverse_proxy panel:3000' $leg && grep -q 'Strict-Transport-Security' $leg && echo 0 || echo 1)" "os blocos antigos apontam para o Headscale e o painel, com os mesmos cabeçalhos"
check "$(grep -q "$DOM" $leg && echo 1 || echo 0)" "o arquivo do legado não menciona o domínio novo"
check "$(grep -q '^compose up -d' "$W/docker.log" && echo 0 || echo 1)" "subiu os serviços (docker compose up -d)"
check "$(grep -q -- "--resolve vpn.$DOM:443:127.0.0.1" "$W/curl.log" && echo 0 || echo 1)" "conferiu o painel novo direto no Caddy local (não depende do IP público)"
check "$(grep -q 'continua respondendo: https://vpn' <<<"$out" && echo 0 || echo 1)" "conferiu que o endereço antigo continua respondendo"

# ---------------------------------------------------------------------------------------------------------------------------
echo "-- repetir não estraga"
novo_ambiente; printf '\n\n' | run $DOM >/dev/null; cp .env "$W/env.depois"; n="$(ls .env.antes-* | wc -l)"
out="$(printf '\n\n' | run $DOM)"; rc=$?
check "$([[ $rc -eq 0 && "$(ls .env.antes-* | wc -l)" == "$n" ]] && cmp -s .env "$W/env.depois" && grep -q 'já usa estes endereços' <<<"$out" && echo 0 || echo 1)" "mesmo domínio de novo: nada muda e nenhuma cópia nova"

echo "-- trocar de um domínio para outro"
export FAKE_DNS="vpn.$DOM=$IP hs.$DOM=$IP vpn.outro.com.br=$IP hs.outro.com.br=$IP"
export FAKE_OK_HOSTS="vpn.$DOM vpn.outro.com.br"
out="$(printf '\n\nn\n' | run outro.com.br)"; rc=$?
check "$([[ $rc -eq 1 ]] && grep -q 'deixarão de responder' <<<"$out" && grep -q "^VPN_HOST=vpn.$DOM\$" .env && echo 0 || echo 1)" "perder o sslip.io antigo exige confirmação; recusar cancela sem mexer"
out="$(printf '\n\ns\n' | run outro.com.br)"; rc=$?
check "$([[ $rc -eq 0 ]] && grep -q '^VPN_HOST=vpn.outro.com.br$' .env && grep -q "^VPN_HOST_LEGADO=vpn.$DOM\$" .env && grep -q "^vpn.$DOM {" caddy/sites/legado.caddy && echo 0 || echo 1)" "confirmando: o legado passa a ser o domínio anterior"
export FAKE_OK_HOSTS="vpn.$DOM vpn.$IP.sslip.io"

# ---------------------------------------------------------------------------------------------------------------------------
echo "-- só os endereços novos"
novo_ambiente
out="$(printf '\n\ns\n' | run $DOM --so-novos)"; rc=$?
check "$([[ $rc -eq 0 && ! -e caddy/sites/legado.caddy ]] && grep -q '^HS_HOST_LEGADO=$' .env && grep -q '^VPN_HOST_LEGADO=$' .env && echo 0 || echo 1)" "--so-novos: sem arquivo de legado e campos de legado vazios"
check "$(grep -q 'NÃO respondem' <<<"$out" && echo 0 || echo 1)" "--so-novos: avisa que as máquinas antigas precisam ser reconectadas"
novo_ambiente; cp .env "$W/env.orig"
printf '\n\nn\n' | run $DOM --so-novos >/dev/null; rc=$?
check "$([[ $rc -eq 1 ]] && cmp -s .env "$W/env.orig" && echo 0 || echo 1)" "--so-novos sem confirmar: cancela sem alterar"

# ---------------------------------------------------------------------------------------------------------------------------
echo "-- se o painel novo não responde, volta ao que estava"
novo_ambiente; cp .env "$W/env.orig"
out="$(printf '\n\n' | FAKE_OK_HOSTS="vpn.$IP.sslip.io" run $DOM)"; rc=$?
check "$([[ $rc -eq 1 ]] && cmp -s .env "$W/env.orig" && echo 0 || echo 1)" "falha de saúde: .env restaurado, idêntico ao original"
check "$([[ ! -e caddy/sites/legado.caddy ]] && echo 0 || echo 1)" "falha de saúde: o arquivo de legado criado é removido"
check "$([[ "$(grep -c '^compose up -d' "$W/docker.log")" == "2" ]] && echo 0 || echo 1)" "falha de saúde: subiu duas vezes (a troca e a volta)"
check "$(grep -q 'Restaurado' <<<"$out" && grep -q 'logs --tail=50 caddy' <<<"$out" && echo 0 || echo 1)" "falha de saúde: explica como investigar"

novo_ambiente
printf '# legado antigo\n' > caddy/sites/legado.caddy; cp caddy/sites/legado.caddy "$W/legado.orig"
printf '\n\n' | FAKE_OK_HOSTS="vpn.$IP.sslip.io" run $DOM >/dev/null; rc=$?
check "$([[ $rc -eq 1 ]] && cmp -s caddy/sites/legado.caddy "$W/legado.orig" && echo 0 || echo 1)" "falha de saúde: um legado que já existia volta como estava"

# ---------------------------------------------------------------------------------------------------------------------------
echo "-- detalhes"
novo_ambiente
out="$(printf '\n\n' | run 'HTTPS://Exemplo.COM.br/')"; rc=$?
check "$([[ $rc -eq 0 ]] && grep -q "^VPN_HOST=vpn.$DOM\$" .env && echo 0 || echo 1)" "https://, maiúsculas e barra final são normalizados"
novo_ambiente
out="$(printf 'painel.%s\ncontrole.%s\n' "$DOM" "$DOM" | FAKE_DNS="painel.$DOM=$IP controle.$DOM=$IP" FAKE_OK_HOSTS="painel.$DOM vpn.$IP.sslip.io" run $DOM)"; rc=$?
check "$([[ $rc -eq 0 ]] && grep -q "^VPN_HOST=painel.$DOM\$" .env && grep -q "^HS_HOST=controle.$DOM\$" .env && echo 0 || echo 1)" "nomes personalizados para o painel e o servidor de controle"
novo_ambiente
printf 'x.%s\nx.%s\n' "$DOM" "$DOM" | FAKE_DNS="x.$DOM=$IP" run $DOM >/dev/null; rc=$?
check "$([[ $rc -eq 1 ]] && echo 0 || echo 1)" "o mesmo nome para o painel e o controle é recusado"
novo_ambiente
out="$(printf '\n\n' | FAKE_DNS6="vpn.$DOM=2001:db8::1" run $DOM)"; rc=$?
check "$([[ $rc -eq 0 ]] && grep -q 'registro IPv6' <<<"$out" && echo 0 || echo 1)" "registro AAAA verdadeiro: avisa, mas segue"
novo_ambiente
out="$(printf '\n\n' | FAKE_DNS6="vpn.$DOM=::ffff:$IP hs.$DOM=::ffff:$IP" run $DOM)"; rc=$?
check "$([[ $rc -eq 0 ]] && ! grep -q 'registro IPv6' <<<"$out" && echo 0 || echo 1)" "endereço IPv4 'embrulhado' em IPv6 (::ffff:) não gera aviso falso"
novo_ambiente
printf '\n\n' | FAKE_DNS="" run $DOM --sem-checar-dns >/dev/null; rc=$?
check "$rc" "--sem-checar-dns pula a conferência do DNS"
novo_ambiente
./scripts/dominio-configurar.sh --opcao-inexistente >/dev/null 2>&1; rc=$?
check "$([[ $rc -eq 2 ]] && echo 0 || echo 1)" "opção desconhecida: código 2"

# ---------------------------------------------------------------------------------------------------------------------------
if command -v caddy >/dev/null 2>&1; then
  echo "-- configuração do Caddy (caddy adapt)"
  novo_ambiente
  printf '\n\n' | run $DOM >/dev/null
  cfg="$W/Caddyfile.teste"
  sed "s#/etc/caddy/sites/#$W/repo/caddy/sites/#" caddy/Caddyfile > "$cfg"
  set -a; . ./.env; set +a
  json="$(caddy adapt --config "$cfg" --adapter caddyfile 2>"$W/adapt.err")"; rc=$?
  check "$rc" "caddy adapt aceita o Caddyfile com o arquivo de legado ($(head -c 120 "$W/adapt.err" | tr '\n' ' '))"
  for h in "vpn.$DOM" "hs.$DOM" "vpn.$IP.sslip.io" "hs.$IP.sslip.io"; do
    check "$(grep -q "\"$h\"" <<<"$json" && echo 0 || echo 1)" "o Caddy atende $h"
  done
  printf '\n\n' | FAKE_OK_HOSTS="x" run "$DOM" >/dev/null 2>&1
else
  echo "(caddy não instalado: conferência da configuração do Caddy pulada)"
fi

echo
if [[ $fails -eq 0 ]]; then echo "TODOS OS TESTES PASSARAM"; else echo "$fails FALHA(S)"; exit 1; fi

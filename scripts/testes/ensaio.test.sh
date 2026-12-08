#!/usr/bin/env bash
# Testa scripts/backup-ensaio.sh (ensaio de restauração) com docker e curl falsos, bancos SQLite de verdade e chaves age de teste.
# Garante, principalmente, que o ensaio NÃO toca em produção: nada de `docker compose` sem projeto próprio, nada de container_name,
# portas só em 127.0.0.1, Telegram e aviso de backup esvaziados, e tudo apagado no fim (inclusive quando falha).
# Precisa de: age, python3 e de root (os scripts reais rodam com sudo).   Uso: sudo ./scripts/testes/ensaio.test.sh
set -uo pipefail
[[ $EUID -eq 0 ]] || { echo "Rode como root (sudo): o script testado muda o dono de arquivos." >&2; exit 1; }
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fails=0
check() { if [[ "$1" == "0" ]]; then echo "ok   $2"; else echo "FAIL $2"; fails=$((fails + 1)); fi; }
yn() { if "$@"; then echo 0; else echo 1; fi; }

W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
mkdir -p "$W/repo/scripts" "$W/repo/headscale" "$W/repo/backups" "$W/repo/data" "$W/bin" "$W/tmpdir" "$W/novo"
cp "$ROOT/scripts/backup-ensaio.sh" "$W/repo/scripts/"
cp "$ROOT/headscale/config.yaml" "$W/repo/headscale/"
cp "$ROOT/.env.example" "$W/repo/.env.example"
chmod +x "$W"/repo/scripts/*.sh
cd "$W/repo" || exit 1
export TMPDIR="$W/tmpdir"

# ---- "produção": dados e .env que o ensaio nunca pode alterar ------------------------------------------------------
echo "PRODUCAO=nao-mexa" > .env
echo "dados-de-producao" > data/marca.txt
prod_hash() { (cd "$W/repo" && find .env data -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1); }
H0="$(prod_hash)"

# ---- um backup "de verdade": bancos SQLite com redes/máquinas/contas e o .env ---------------------------------------
mkbackup() { # mkbackup DESTINO.tar.gz [corromper-banco|sem-chave|sem-env-key|caminho-ruim]
  local out="$1" modo="${2:-}" d="$W/bk.$$"
  rm -rf "$d"; mkdir -p "$d/data/headscale" "$d/data/panel"
  python3 -I - "$d" <<'EOF'
import sqlite3, sys
d = sys.argv[1]
h = sqlite3.connect(d + "/data/headscale/db.sqlite")
h.execute("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)")
h.execute("CREATE TABLE nodes (id INTEGER PRIMARY KEY, hostname TEXT)")
h.executemany("INSERT INTO users (name) VALUES (?)", [("nca",), ("rederogerio",)])
h.executemany("INSERT INTO nodes (hostname) VALUES (?)", [("vps",), ("pc",), ("dev-01",)])
h.commit(); h.close()
p = sqlite3.connect(d + "/data/panel/rgconnect.sqlite")
p.execute("CREATE TABLE networks (id INTEGER PRIMARY KEY, name TEXT)")
p.execute("CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT)")
p.executemany("INSERT INTO networks (name) VALUES (?)", [("nca",), ("rederogerio",)])
p.execute("INSERT INTO users (username) VALUES ('maria')")
p.commit(); p.close()
EOF
  echo "noise" > "$d/data/headscale/noise_private.key"
  cat > "$d/.env" <<EOF
HS_HOST=hs.exemplo.tech
VPN_HOST=vpn.exemplo.tech
PUBLIC_IP=203.0.113.7
HEADSCALE_VERSION=0.29.7
HEADSCALE_API_KEY=chave-de-api-do-teste
ADMIN_USER=admin
ADMIN_PASSWORD='senha-do-admin-no-backup'
SESSION_SECRET=segredo-do-teste
TELEGRAM_BOT_TOKEN=123456:TOKEN-SECRETO-DO-BOT
TELEGRAM_CHAT_ID=-100999
TELEGRAM_APPROVER_IDS=42
BACKUP_REMOTE=nuvem:rgconnect-backups
BACKUP_HEARTBEAT_URL=https://hc-ping.com/aaaa
EOF
  case "$modo" in
    corromper-banco) head -c 600 /dev/urandom > "$d/data/panel/rgconnect.sqlite" ;;
    sem-chave) rm -f "$d/data/headscale/noise_private.key" ;;
    sem-env-key) sed -i '/^HEADSCALE_API_KEY=/d' "$d/.env" ;;
  esac
  if [[ "$modo" == caminho-ruim ]]; then
    (cd "$d" && tar -czf "$out" --transform 's#^\.env$#../fora.env#' .env data/headscale data/panel)
  else
    (cd "$d" && tar -czf "$out" .env data/headscale data/panel)
  fi
  rm -rf "$d"
}

age-keygen -o "$W/chave.txt" 2>/dev/null
RECIP="$(grep -o 'age1[a-z0-9]*' "$W/chave.txt" | head -n1)"
mkbackup "$W/ok.tar.gz"
age -r "$RECIP" -o "$W/ok.tar.gz.age" "$W/ok.tar.gz"
mkbackup "$W/banco-ruim.tar.gz" corromper-banco
mkbackup "$W/sem-chave.tar.gz" sem-chave
mkbackup "$W/sem-env.tar.gz" sem-env-key
mkbackup "$W/caminho.tar.gz" caminho-ruim
head -c 3000 /dev/urandom > "$W/lixo.tar.gz"

# ---- docker e curl falsos --------------------------------------------------------------------------------------------
cat > "$W/bin/docker" <<EOS
#!/usr/bin/env bash
echo "\$*" >> "$W/docker.log"
case "\$1 \$2" in
  "compose version") echo "Docker Compose version v2"; exit 0 ;;
  "image inspect") [[ "\${FAKE_NO_PANEL_IMAGE:-0}" == 1 ]] && exit 1; exit 0 ;;
  "image rm") exit 0 ;;
esac
if [[ "\$1" == compose ]]; then
  for a in "\$@"; do [[ "\$a" == up ]] && up=1; [[ "\$a" == down ]] && down=1; done
  # guarda o compose gerado para o teste olhar depois (ele some com a pasta temporária)
  for a in "\$@"; do [[ "\$prev" == -f ]] && cp "\$a" "$W/compose-gerado.yml" 2>/dev/null; [[ "\$prev" == --env-file ]] && cp "\$a" "$W/env-gerado" 2>/dev/null; prev="\$a"; done
  [[ "\${up:-}" == 1 && "\${FAKE_UP_FAIL:-0}" == 1 ]] && { echo "erro de mentira ao subir" >&2; exit 1; }
  [[ "\${down:-}" == 1 ]] && echo down >> "$W/down.log"
  exit 0
fi
exit 0
EOS
cat > "$W/bin/curl" <<'EOS'
#!/usr/bin/env bash
# últimos argumentos: URL; -o ARQ e -w FMT como no curl de verdade
out=""; fmt=""; auth=""; prev=""
for a in "$@"; do
  [[ "$prev" == -o ]] && out="$a"
  [[ "$prev" == -w ]] && fmt="$a"
  [[ "$prev" == -H ]] && auth="$a"
  prev="$a"; url="$a"
done
echo "$url" >> "$FAKE_CURL_LOG"
emit() { if [[ -n "$out" ]]; then printf '%s' "$1" > "$out"; else printf '%s' "$1"; fi; }
case "$url" in
  */health) [[ "${FAKE_HEALTH:-ok}" == ok ]] || exit 22; [[ "$url" == *"$FAKE_HS_PORT"* && "${FAKE_HS_DOWN:-0}" == 1 ]] && exit 22; printf ok ;;
  */api/v1/user)
    [[ "$auth" == *"chave-de-api-do-teste"* ]] || { emit '{"code":401,"message":"Unauthorized"}'; exit 0; }
    emit "{\"users\":[${FAKE_USERS:-{\"name\":\"nca\"\},{\"name\":\"rederogerio\"\}}]}" ;;
  */api/v1/node) emit "{\"nodes\":[$(python3 -c "print(','.join(['{}']*${FAKE_NODES:-3}))")]}" ;;
  */api/v1/policy) emit "${FAKE_POLICY:-{\"policy\":\"{\\\"grants\\\":[{\\\"src\\\":[\\\"nca@\\\"]},{\\\"src\\\":[\\\"rederogerio@\\\"]}]}\"\}}" ;;
  */api/public/info) emit "{\"loginServer\":\"${FAKE_LOGIN_SERVER:-https://hs.exemplo.tech}\",\"publicUrl\":\"https://vpn.exemplo.tech\"}" ;;
  */api/auth/login)
    case "${FAKE_LOGIN:-200}" in
      200) emit '{"ok":true}'; code=200 ;;
      totp) emit '{"error":"Informe o código","needTotp":true}'; code=401 ;;
      *) emit '{"error":"Usuário, senha ou código incorretos.","needTotp":false}'; code=401 ;;
    esac
    [[ "$fmt" == *http_code* ]] && printf '%s' "$code"; exit 0 ;;
  *) exit 22 ;;
esac
exit 0
EOS
chmod +x "$W/bin/docker" "$W/bin/curl"
export PATH="$W/bin:$PATH" ENSAIO_TENTATIVAS=2 ENSAIO_ESPERA_S=0 FAKE_CURL_LOG="$W/curl.log" FAKE_HS_PORT="@@"
reset() { : > "$W/docker.log"; : > "$W/curl.log"; : > "$W/down.log"; rm -f "$W/compose-gerado.yml" "$W/env-gerado"; unset FAKE_UP_FAIL FAKE_HEALTH FAKE_USERS FAKE_NODES FAKE_POLICY FAKE_LOGIN FAKE_LOGIN_SERVER FAKE_NO_PANEL_IMAGE FAKE_HS_DOWN; }
run() { ./scripts/backup-ensaio.sh "$@" 2>&1; }
sobras() { find "$W/tmpdir" -mindepth 1 -maxdepth 1 | wc -l; }

# ---------------------------------------------------------------------------------------------------------------------------
echo "-- backup bom: ensaio completo"
reset
out="$(run "$W/ok.tar.gz")"; rc=$?
check "$rc" "ensaio completo com backup bom: código 0"
check "$(grep -q 'ENSAIO OK' <<<"$out" && echo 0 || echo 1)" "diz ENSAIO OK com o tempo"
check "$(grep -q '2 rede(s) (nca rederogerio), 3 máquina(s) no Headscale e 1 conta' <<<"$out" && echo 0 || echo 1)" "mostra o que o backup tem (redes, máquinas, contas) para você conferir"
check "$(grep -q 'chave de API restaurada entra' <<<"$out" && grep -q 'todas as 2 rede(s) do painel têm usuário' <<<"$out" && grep -q 'lista 3 máquina' <<<"$out" && grep -q 'política de acesso foi aplicada' <<<"$out" && echo 0 || echo 1)" "confere API, usuários, máquinas e política"
check "$(grep -q 'senha do administrador do backup entra no painel' <<<"$out" && echo 0 || echo 1)" "confere a senha do administrador"
check "$([[ "$(prod_hash)" == "$H0" ]] && echo 0 || echo 1)" "produção intacta: .env e data/ do repositório não mudaram"
check "$([[ -s backups/.ultimo-ensaio ]] && echo 0 || echo 1)" "registra o horário do último ensaio completo"
check "$([[ "$(sobras)" == 0 ]] && echo 0 || echo 1)" "nada sobra na pasta temporária"

echo "-- isolamento da cópia"
check "$(! grep -vE '^compose (version|-p rgensaio-[0-9]+-[0-9]+ -f )|^image (inspect|rm) ' "$W/docker.log" | grep -q . && echo 0 || echo 1)" "todo 'docker compose' usa projeto próprio (-p rgensaio-...) e arquivo próprio (-f): nunca o de produção"
check "$(grep -q 'compose.* up -d' "$W/docker.log" && grep -q 'compose.* down -v --remove-orphans' "$W/docker.log" && echo 0 || echo 1)" "sobe e depois derruba (down -v) a cópia"
check "$(! grep -qE '^\s+container_name:' "$W/compose-gerado.yml" && echo 0 || echo 1)" "o compose do ensaio não fixa container_name (não bate com os de produção)"
check "$(! grep -E '^\s+- "[0-9]+:[0-9]+' "$W/compose-gerado.yml" | grep -q . && grep -c '127.0.0.1:' "$W/compose-gerado.yml" | grep -qx 2 && echo 0 || echo 1)" "as duas portas publicadas são só em 127.0.0.1 (nada de 80, 443 ou 3478)"
check "$(! grep -qE 'caddy|3478' "$W/compose-gerado.yml" && echo 0 || echo 1)" "sem Caddy e sem a porta STUN"
check "$(grep -q '^TELEGRAM_BOT_TOKEN=$' "$W/env-gerado" && grep -q '^TELEGRAM_CHAT_ID=$' "$W/env-gerado" && grep -q '^TELEGRAM_APPROVER_IDS=$' "$W/env-gerado" && echo 0 || echo 1)" "Telegram esvaziado na cópia (o monitor não manda aviso nem disputa o bot de produção)"
check "$(grep -q '^BACKUP_REMOTE=$' "$W/env-gerado" && grep -q '^BACKUP_HEARTBEAT_URL=$' "$W/env-gerado" && echo 0 || echo 1)" "destino e aviso do backup esvaziados na cópia"
check "$(! grep -rq 'TOKEN-SECRETO-DO-BOT' "$W/compose-gerado.yml" && echo 0 || echo 1)" "o token do Telegram não vai para o compose"
check "$(! grep -q 'TOKEN-SECRETO\|senha-do-admin\|chave-de-api' <<<"$out" && echo 0 || echo 1)" "a saída nunca mostra segredos"
check "$(grep -q '127.0.0.1:[0-9]*/health' "$W/curl.log" && ! grep -qv '127.0.0.1' "$W/curl.log" && echo 0 || echo 1)" "as conferências falam só com 127.0.0.1"

echo "-- backup externo criptografado (.age)"
reset
out="$(AGE_IDENTITY="$W/chave.txt" run "$W/ok.tar.gz.age")"; rc=$?
check "$rc" ".age com a chave certa: ensaio completo"
other="$W/outra.txt"; age-keygen -o "$other" 2>/dev/null
reset
out="$(AGE_IDENTITY="$other" run "$W/ok.tar.gz.age")"; rc=$?
check "$([[ $rc -eq 1 ]] && grep -q 'chave errada' <<<"$out" && echo 0 || echo 1)" ".age com chave errada: falha explicando"
check "$([[ ! -s "$W/docker.log" ]] && echo 0 || echo 1)" "chave errada: nem chegou a usar o docker"
out="$(printf '%s\n' "$(cat "$W/chave.txt")" | run "$W/ok.tar.gz.age")"; rc=$?
check "$rc" ".age com a chave colada no stdin: funciona (a chave não vai para o disco)"
check "$([[ "$(sobras)" == 0 ]] && echo 0 || echo 1)" "e nada sobra na pasta temporária"

echo "-- backups com problema: o ensaio acusa e não sobe nada"
for caso in banco-ruim sem-chave sem-env caminho lixo; do
  reset
  out="$(run "$W/$caso.tar.gz")"; rc=$?
  check "$([[ $rc -eq 1 ]] && grep -q 'FAIL\|NÃO está pronto' <<<"$out" && echo 0 || echo 1)" "$caso: falha (código 1)"
  check "$([[ ! -s "$W/docker.log" ]] && echo 0 || echo 1)" "$caso: não subiu docker"
  check "$([[ "$(prod_hash)" == "$H0" && "$(sobras)" == 0 ]] && echo 0 || echo 1)" "$caso: produção intacta e sem sobras"
done
reset; out="$(run "$W/banco-ruim.tar.gz")"
check "$(grep -q 'banco data/panel/rgconnect.sqlite com problema' <<<"$out" && echo 0 || echo 1)" "banco corrompido: aponta qual"
reset; out="$(run "$W/sem-chave.tar.gz")"
check "$(grep -q 'falta data/headscale/noise_private.key' <<<"$out" && echo 0 || echo 1)" "sem a chave do servidor: aponta qual arquivo falta"
reset; out="$(run "$W/sem-env.tar.gz")"
check "$(grep -q '.env do backup sem HEADSCALE_API_KEY' <<<"$out" && echo 0 || echo 1)" ".env sem HEADSCALE_API_KEY: aponta"
reset; out="$(run "$W/caminho.tar.gz")"
check "$(grep -q "caminhos absolutos ou com '..'" <<<"$out" && [[ ! -e "$W/fora.env" && ! -e "$W/../fora.env" ]] && echo 0 || echo 1)" "caminho '..' no tar: recusa e não escreve fora da pasta temporária"
rm -f backups/.ultimo-ensaio

echo "-- falhas na cópia isolada: acusa, e derruba e apaga mesmo assim"
reset; out="$(FAKE_UP_FAIL=1 run "$W/ok.tar.gz")"; rc=$?
check "$([[ $rc -eq 1 ]] && grep -q 'não consegui subir a cópia isolada' <<<"$out" && echo 0 || echo 1)" "docker não sobe: falha explicando"
check "$([[ -s "$W/down.log" && "$(sobras)" == 0 ]] && echo 0 || echo 1)" "docker não sobe: ainda assim derruba o projeto e apaga a pasta"
reset; out="$(FAKE_HEALTH=nao run "$W/ok.tar.gz")"; rc=$?
check "$([[ $rc -eq 1 ]] && grep -q 'Headscale não respondeu' <<<"$out" && echo 0 || echo 1)" "Headscale não responde: falha"
check "$([[ -s "$W/down.log" && "$(sobras)" == 0 ]] && echo 0 || echo 1)" "Headscale não responde: derruba e apaga"
reset; out="$(FAKE_USERS='{"name":"nca"}' run "$W/ok.tar.gz")"; rc=$?
check "$([[ $rc -eq 1 ]] && grep -q 'redes do painel sem usuário no Headscale: rederogerio' <<<"$out" && echo 0 || echo 1)" "rede do painel sem usuário no Headscale restaurado: acusa qual"
reset; out="$(FAKE_NODES=2 run "$W/ok.tar.gz")"; rc=$?
check "$([[ $rc -eq 1 ]] && grep -q 'banco tem 3 máquina(s), mas o Headscale lista 2' <<<"$out" && echo 0 || echo 1)" "máquinas do banco x do Headscale diferentes: acusa"
reset; out="$(FAKE_POLICY='{"policy":"{}"}' run "$W/ok.tar.gz")"; rc=$?
check "$([[ $rc -eq 1 ]] && grep -q 'política de acesso' <<<"$out" && echo 0 || echo 1)" "sem política aplicada: acusa"
reset; out="$(FAKE_LOGIN_SERVER=https://hs.outro.com run "$W/ok.tar.gz")"; rc=$?
check "$([[ $rc -eq 1 ]] && grep -q "anuncia 'https://hs.outro.com'" <<<"$out" && echo 0 || echo 1)" "painel anunciando outro servidor de controle: acusa"
reset; out="$(FAKE_LOGIN=erro run "$W/ok.tar.gz")"; rc=$?
check "$([[ $rc -eq 1 ]] && grep -q 'NÃO entra no painel' <<<"$out" && echo 0 || echo 1)" "senha do administrador do backup não entra: acusa"
reset; out="$(FAKE_LOGIN=totp run "$W/ok.tar.gz")"; rc=$?
check "$([[ $rc -eq 0 ]] && grep -q 'pediu o código do 2FA' <<<"$out" && echo 0 || echo 1)" "administrador com 2FA: a senha aceita e o pedido do código contam como OK"
reset; out="$(FAKE_NO_PANEL_IMAGE=1 run "$W/ok.tar.gz")"; rc=$?
check "$([[ $rc -eq 0 ]] && grep -q 'build: ' "$W/compose-gerado.yml" && grep -q 'image rm' "$W/docker.log" && echo 0 || echo 1)" "sem a imagem do painel: constrói uma só do ensaio e a remove no fim"

echo "-- sem docker"
reset; rm -f backups/.ultimo-ensaio
out="$(run "$W/ok.tar.gz" --sem-docker)"; rc=$?
check "$([[ $rc -eq 0 ]] && grep -q 'só arquivos' <<<"$out" && grep -q 'sem-docker' <<<"$out" && echo 0 || echo 1)" "--sem-docker: confere arquivos e bancos e avisa o que não fez"
check "$([[ ! -s "$W/docker.log" && ! -e backups/.ultimo-ensaio ]] && echo 0 || echo 1)" "--sem-docker: não usa docker e não registra como ensaio completo"
reset; out="$(./scripts/backup-ensaio.sh --opcao-inexistente 2>&1)"; rc=$?
check "$([[ $rc -eq 2 ]] && echo 0 || echo 1)" "opção desconhecida: código 2"
check "$([[ "$(prod_hash)" == "$H0" ]] && echo 0 || echo 1)" "no fim de tudo, a produção continua exatamente como estava"

echo
if [[ $fails -eq 0 ]]; then echo "TODOS OS TESTES PASSARAM"; else echo "$fails FALHA(S)"; exit 1; fi

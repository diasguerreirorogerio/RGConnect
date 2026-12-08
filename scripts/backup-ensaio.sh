#!/usr/bin/env bash
# Ensaio de restauração: prova que o backup do RGConnect dá um sistema que FUNCIONA, sem tocar no que está em produção.
#
# O que faz:
#   1. pega o backup (o mais recente do destino externo, ou o arquivo que você indicar), abre e confere o conteúdo e os bancos;
#   2. sobe uma CÓPIA ISOLADA (Headscale + painel) a partir dele, numa pasta temporária, com nome de projeto próprio, só em
#      127.0.0.1 e sem Telegram nem aviso de backup, e confere: o Headscale abriu o banco e aceita a chave de API restaurada,
#      todas as redes do painel têm usuário no Headscale, a política foi aplicada, e a senha do administrador entra;
#   3. derruba e apaga tudo. Os dados, o .env e os contêineres de produção não são tocados.
# Pode ser rodado no próprio VPS de produção (não usa as portas nem os nomes dele), mas o ideal, de vez em quando, é num servidor
# descartável: veja docs/ENSAIO-RESTAURACAO.md.
#
# Uso:
#   ./scripts/backup-ensaio.sh                      o mais recente do destino externo (BACKUP_REMOTE do .env); cola a chave age
#   ./scripts/backup-ensaio.sh ARQUIVO              um arquivo local (.tar.gz ou .tar.gz.age) ou um nome do destino externo
#   ./scripts/backup-ensaio.sh --sem-docker         só confere os arquivos e os bancos (não sobe nada)
# Opcional: AGE_IDENTITY=/caminho/chave.txt (em vez de colar a chave).
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
ROOT="$(pwd)"
START="$(date +%s)"

USE_DOCKER=1
ARG=""
for a in "$@"; do
  case "$a" in
    --sem-docker) USE_DOCKER=0 ;;
    -h|--help) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "Opção desconhecida: $a" >&2; exit 2 ;;
    *) ARG="$a" ;;
  esac
done

fails=0
ok()   { echo "ok   $*"; }
bad()  { echo "FAIL $*"; fails=$((fails + 1)); }
warn() { echo "aviso: $*"; }
die()  { echo "$*" >&2; exit 2; }

command -v python3 >/dev/null || die "Instale o python3 (sudo apt install python3): ele lê os bancos do backup."
REMOTE=""
if [[ -f .env ]]; then REMOTE="$(grep -m1 '^BACKUP_REMOTE=' .env | cut -d= -f2- | tr -d "'\"")"; fi

tmp="$(mktemp -d)"
chmod 700 "$tmp"
PROJECT=""
PANEL_BUILT=""
cleanup() {
  # Só o que ESTE ensaio criou: projeto próprio, pasta temporária. Nunca `docker compose` sem -p.
  if [[ -n "$PROJECT" ]]; then
    docker compose -p "$PROJECT" -f "$tmp/stack/docker-compose.yml" --env-file "$tmp/stack/.env" down -v --remove-orphans >/dev/null 2>&1 || true
    [[ -z "$PANEL_BUILT" ]] || docker image rm "$PANEL_BUILT" >/dev/null 2>&1 || true
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT
trap 'echo; echo "Interrompido. Limpando o ensaio..." >&2; exit 130' INT TERM

finish() {
  echo
  if [[ $fails -eq 0 ]]; then
    echo "ENSAIO OK em $(( $(date +%s) - START )) s. ${1:-}"
    exit 0
  fi
  echo "$fails problema(s) no ensaio ($(( $(date +%s) - START )) s). O backup NÃO está pronto para uma restauração: veja os itens FAIL acima."
  exit 1
}

# ---------- 1. o arquivo ----------
local_file=""
if [[ -n "$ARG" && -f "$ARG" ]]; then
  local_file="$ARG"; name="$(basename "$ARG")"; origem="arquivo local"
else
  [[ -n "$REMOTE" ]] || die "BACKUP_REMOTE não está no .env e nenhum arquivo local foi informado."
  command -v rclone >/dev/null || die "Instale o rclone (sudo apt install rclone)."
  name="${ARG:-$(rclone lsf "$REMOTE" --files-only --include 'rgconnect-*.tar.gz.age' 2>/dev/null | sort | tail -n1)}"
  origem="$REMOTE"
  [[ -n "$name" ]] || { bad "nenhum backup rgconnect-*.tar.gz.age em $REMOTE"; finish; }
  rclone copyto "$REMOTE/$name" "$tmp/baixado" --retries 3 >/dev/null 2>&1 || { bad "não consegui baixar $name"; finish; }
  local_file="$tmp/baixado"
fi
ok "backup escolhido: $name ($origem, $(stat -c %s "$local_file") bytes)"

# ---------- 2. abrir ----------
tarball="$local_file"
if [[ "$name" == *.age ]]; then
  command -v age >/dev/null || die "Instale o age (sudo apt install age)."
  if [[ -n "${AGE_IDENTITY:-}" ]]; then
    [[ -f "$AGE_IDENTITY" ]] || die "AGE_IDENTITY aponta para um arquivo que não existe."
    age -d -i "$AGE_IDENTITY" -o "$tmp/backup.tar.gz" "$local_file" 2>/dev/null; rc=$?
  else
    echo "Cole a chave privada age (as linhas que começam com AGE-SECRET-KEY-) e aperte Ctrl+D numa linha vazia." >&2
    echo "Ela não é gravada em disco." >&2
    identity="$(cat)"
    printf '%s\n' "$identity" | age -d -i - -o "$tmp/backup.tar.gz" "$local_file" 2>/dev/null; rc=$?
    unset identity
  fi
  [[ $rc -eq 0 ]] || { bad "não consegui abrir o backup: chave errada ou arquivo corrompido"; finish; }
  ok "abriu com a chave privada"
  tarball="$tmp/backup.tar.gz"
fi

if ! tar -tzf "$tarball" > "$tmp/lista.txt" 2>/dev/null; then bad "o conteúdo (tar.gz) está corrompido"; finish; fi
# o backup é nosso, mas um arquivo trocado não pode escrever fora da pasta temporária
if grep -Eq '(^/|(^|/)\.\.(/|$))' "$tmp/lista.txt"; then bad "o backup tem caminhos absolutos ou com '..': não vou extrair"; finish; fi
for f in .env data/headscale/db.sqlite data/headscale/noise_private.key data/panel/rgconnect.sqlite; do
  if grep -qx "$f" "$tmp/lista.txt"; then ok "contém $f"; else bad "falta $f no backup"; fi
done
[[ $fails -eq 0 ]] || finish

mkdir "$tmp/restaurado"
tar -xzf "$tarball" -C "$tmp/restaurado" 2>/dev/null || { bad "não consegui extrair o backup"; finish; }
R="$tmp/restaurado"

# ---------- 3. bancos e .env ----------
sqlq() { # sqlq ARQUIVO "SELECT ..." -> primeira coluna de cada linha; erro vira "ERRO: ..."
  python3 -I -c 'import sqlite3, sys
try:
    c = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True)
    for row in c.execute(sys.argv[2]).fetchall():
        print(row[0])
except Exception as e:
    print("ERRO: %s" % e)' "$1" "$2" 2>&1
}
for db in data/headscale/db.sqlite data/panel/rgconnect.sqlite; do
  r="$(sqlq "$R/$db" 'PRAGMA integrity_check' | head -n1)"
  if [[ "$r" == "ok" ]]; then ok "banco $db íntegro"; else bad "banco $db com problema: $r"; fi
done
for v in ADMIN_PASSWORD SESSION_SECRET HEADSCALE_API_KEY HS_HOST VPN_HOST; do
  if grep -q "^$v=.\+" "$R/.env"; then ok ".env tem $v"; else bad ".env do backup sem $v"; fi
done

mapfile -t REDES < <(sqlq "$R/data/panel/rgconnect.sqlite" 'SELECT name FROM networks ORDER BY name' | grep -v '^ERRO')
n_contas="$(sqlq "$R/data/panel/rgconnect.sqlite" 'SELECT COUNT(*) FROM users' | head -n1)"
n_maq="$(sqlq "$R/data/headscale/db.sqlite" 'SELECT COUNT(*) FROM nodes' | head -n1)"
[[ "$n_contas" =~ ^[0-9]+$ ]] || n_contas="?"
[[ "$n_maq" =~ ^[0-9]+$ ]] || n_maq="?"
ok "o backup tem ${#REDES[@]} rede(s) (${REDES[*]:-nenhuma}), $n_maq máquina(s) no Headscale e $n_contas conta(s) de técnico/administrador"
echo "     Confira se esses números batem com o que você espera: é o que voltaria numa restauração."
[[ $fails -eq 0 ]] || finish

if [[ $USE_DOCKER -eq 0 ]]; then
  warn "modo --sem-docker: conferi só os arquivos e os bancos. Rode sem essa opção para subir a cópia isolada."
  finish "(só arquivos)"
fi
command -v docker >/dev/null && docker compose version >/dev/null 2>&1 || { warn "docker não está disponível aqui: conferi só os arquivos e os bancos."; finish "(só arquivos)"; }

# ---------- 4. cópia isolada ----------
free_port() { python3 -I -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])'; }
P_HS="$(free_port)"; P_PANEL="$(free_port)"
PROJECT="rgensaio-$(date +%s)-$$"
stack="$tmp/stack"
mkdir -p "$stack"
mv "$R/data" "$stack/data"
mkdir -p "$stack/headscale"; cp headscale/config.yaml "$stack/headscale/config.yaml"
# O .env restaurado, sem o que falaria com o mundo: Telegram (o monitor do painel mandaria avisos e disputaria as atualizações do bot com
# o de produção) e o destino/aviso do backup.
sed -E 's/^(TELEGRAM_[A-Z_]+|BACKUP_[A-Z_]+)=.*/\1=/' "$R/.env" > "$stack/.env"
chmod 600 "$stack/.env"
envval() { grep -m1 "^$1=" "$stack/.env" | cut -d= -f2- | sed -E "s/^'(.*)'\$/\\1/; s/^\"(.*)\"\$/\\1/"; }
HS_VERSION="$(envval HEADSCALE_VERSION)"
[[ -n "$HS_VERSION" ]] || HS_VERSION="$(grep -m1 '^HEADSCALE_VERSION=' .env.example 2>/dev/null | cut -d= -f2)"
HS_VERSION="${HS_VERSION:-0.29.7}"

if docker image inspect rgconnect-panel:local >/dev/null 2>&1; then
  PANEL_IMG="image: rgconnect-panel:local"
else
  PANEL_BUILT="rgensaio-panel:$PROJECT"
  PANEL_IMG="build: $ROOT/panel
    image: $PANEL_BUILT"
fi

cat > "$stack/docker-compose.yml" <<EOF
# Gerado por scripts/backup-ensaio.sh: cópia ISOLADA para o ensaio. Sem container_name, sem Caddy, sem portas públicas.
name: $PROJECT
services:
  headscale:
    image: docker.io/headscale/headscale:$HS_VERSION
    read_only: true
    command: serve
    tmpfs:
      - /var/run/headscale
    environment:
      HEADSCALE_SERVER_URL: https://\${HS_HOST}
      HEADSCALE_DERP_SERVER_IPV4: \${PUBLIC_IP:-127.0.0.1}
    volumes:
      - ./headscale/config.yaml:/etc/headscale/config.yaml:ro
      - ./data/headscale:/var/lib/headscale
    ports:
      - "127.0.0.1:$P_HS:8080"
  panel:
    $PANEL_IMG
    depends_on:
      - headscale
    environment:
      NODE_ENV: production
      PORT: "3000"
      DATA_DIR: /data
      HEADSCALE_URL: http://headscale:8080
      HEADSCALE_API_KEY: \${HEADSCALE_API_KEY}
      LOGIN_SERVER: https://\${HS_HOST}
      PUBLIC_URL: https://\${VPN_HOST}
      ADMIN_USER: \${ADMIN_USER:-admin}
      ADMIN_PASSWORD: \${ADMIN_PASSWORD}
      ADMIN_TOTP_SECRET: \${ADMIN_TOTP_SECRET:-}
      SESSION_SECRET: \${SESSION_SECRET}
      MAGIC_DNS_DOMAIN: rgconnect.internal
      TELEGRAM_BOT_TOKEN: ""
      TELEGRAM_CHAT_ID: ""
      TELEGRAM_APPROVER_IDS: ""
      TRUST_PROXY: "1"
    volumes:
      - ./data/panel:/data
    ports:
      - "127.0.0.1:$P_PANEL:3000"
EOF
chown -R 1000:1000 "$stack/data/panel" 2>/dev/null || true

echo "Subindo a cópia isolada ($PROJECT, só em 127.0.0.1)..."
dc() { docker compose -p "$PROJECT" -f "$stack/docker-compose.yml" --env-file "$stack/.env" "$@"; }
if ! dc up -d >"$tmp/up.log" 2>&1; then
  bad "não consegui subir a cópia isolada"; tail -n 8 "$tmp/up.log"; finish
fi

http() { curl -sS -m 10 "$@"; }
wait_ok() { # wait_ok URL -> 0 quando responde 2xx
  local _
  for _ in $(seq 1 "${ENSAIO_TENTATIVAS:-60}"); do
    curl -fsS -m 3 "$1" >/dev/null 2>&1 && return 0
    sleep "${ENSAIO_ESPERA_S:-2}"
  done
  return 1
}
HS="http://127.0.0.1:$P_HS"; PANEL="http://127.0.0.1:$P_PANEL"

if wait_ok "$HS/health"; then ok "o Headscale subiu com o banco e as chaves restaurados"
else bad "o Headscale não respondeu"; dc logs --tail=15 headscale 2>&1 | sed 's/^/     /'; finish; fi
if wait_ok "$PANEL/health"; then ok "o painel subiu com o banco restaurado"
else bad "o painel não respondeu"; dc logs --tail=15 panel 2>&1 | sed 's/^/     /'; finish; fi

jsonq() { # jsonq 'expressão python sobre d' < json
  python3 -I -c 'import json, sys
try:
    d = json.load(sys.stdin)
    print(eval(sys.argv[1]))
except Exception as e:
    print("ERRO: %s" % e)' "$1"
}
KEY="$(envval HEADSCALE_API_KEY)"

# a chave de API restaurada tem de funcionar (é o que o painel usa para falar com o Headscale)
users_json="$(http -H "Authorization: Bearer $KEY" "$HS/api/v1/user" 2>&1)"
nomes="$(jsonq '" ".join(sorted(u.get("name", "") for u in d.get("users", [])))' <<<"$users_json")"
if [[ "$users_json" != *'"users"'* ]]; then bad "a chave de API restaurada não entrou no Headscale"
else
  ok "a chave de API restaurada entra no Headscale"
  faltam=""
  for r in "${REDES[@]}"; do [[ " $nomes " == *" $r "* ]] || faltam+="$r "; done
  if [[ -z "$faltam" ]]; then ok "todas as ${#REDES[@]} rede(s) do painel têm usuário no Headscale restaurado"
  else bad "redes do painel sem usuário no Headscale: $faltam"; fi
fi
nodes_json="$(http -H "Authorization: Bearer $KEY" "$HS/api/v1/node" 2>&1)"
n_api="$(jsonq 'len(d.get("nodes", []))' <<<"$nodes_json")"
if [[ "$n_api" =~ ^[0-9]+$ ]]; then
  if [[ "$n_maq" == "?" || "$n_api" == "$n_maq" ]]; then ok "o Headscale restaurado lista $n_api máquina(s)"
  else bad "o banco tem $n_maq máquina(s), mas o Headscale lista $n_api"; fi
else bad "não consegui listar as máquinas no Headscale restaurado"; fi

# o painel aplica a política ao subir: cada rede tem de aparecer nela
sleep 1
pol="$(http -H "Authorization: Bearer $KEY" "$HS/api/v1/policy" 2>&1)"
sem=""
for r in "${REDES[@]}"; do [[ "$pol" == *"$r@"* ]] || sem+="$r "; done
if [[ "$pol" != *grants* && ${#REDES[@]} -gt 0 ]]; then bad "o Headscale restaurado não tem a política de acesso"
elif [[ -n "$sem" ]]; then bad "a política restaurada não menciona: $sem"
else ok "a política de acesso foi aplicada (${#REDES[@]} rede(s))"; fi

info="$(http "$PANEL/api/public/info" 2>&1)"
ls_url="$(jsonq 'd.get("loginServer", "")' <<<"$info")"
esperado="https://$(envval HS_HOST)"
if [[ "$ls_url" == "$esperado" ]]; then ok "o painel anuncia o servidor de controle do .env: $ls_url"
else bad "o painel anuncia '$ls_url' em vez de '$esperado'"; fi

# a senha do administrador do .env restaurado entra? (com 2FA, o painel pede o código: a senha foi aceita)
code="$(http -o "$tmp/login.json" -w '%{http_code}' -X POST -H 'Content-Type: application/json' \
  --data "$(python3 -I -c 'import json, sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' "$(envval ADMIN_USER)" "$(envval ADMIN_PASSWORD)")" \
  "$PANEL/api/auth/login" 2>/dev/null)"
need_totp="$(jsonq 'd.get("needTotp", False)' < "$tmp/login.json" 2>/dev/null)"
if [[ "$code" == "200" ]]; then ok "a senha do administrador do backup entra no painel"
elif [[ "$code" == "401" && "$need_totp" == "True" ]]; then ok "a senha do administrador do backup foi aceita (o painel pediu o código do 2FA)"
else bad "a senha do administrador do backup NÃO entra no painel (resposta $code)"; fi

# o que ficou
if [[ $fails -eq 0 ]]; then
  mkdir -p backups && date +%s > backups/.ultimo-ensaio
  finish "O backup \"$name\" restaura um sistema que funciona."
fi
finish

#!/usr/bin/env bash
# Testa scripts/rgconnect-arquivos.py (receber e mandar arquivos pela VPN no servidor) e scripts/arquivos-configurar.sh.
# O tailscale, o systemctl e o ufw são falsos (no PATH). Com o mono instalado, também confere com o código de verdade do
# app Windows (FileTransfer.cs) nos dois sentidos.
# Uso: ./scripts/testes/arquivos.test.sh
# As variáveis são lidas dentro das conferências (confere usa eval), que o shellcheck não enxerga.
# shellcheck disable=SC2034
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PY="$ROOT/scripts/rgconnect-arquivos.py"
W="$(mktemp -d)"
PIDS=()
limpa() { for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null || true; done; rm -rf "$W"; }
trap limpa EXIT
falhas=0
ok() { echo "ok   $1"; }
falha() { echo "FALHA $1" >&2; falhas=$((falhas + 1)); }
confere() { if eval "$1"; then ok "$2"; else falha "$2"; fi; }

# ---------- tailscale falso ----------
mkdir -p "$W/bin"
cat > "$W/bin/tailscale" <<'T'
#!/usr/bin/env bash
case "$1 ${2:-}" in
  "status --json") cat "$FAKE_TS_STATUS" ;;
  "ip -4") [[ -n "${FAKE_TS_IP:-}" ]] && echo "$FAKE_TS_IP" ;;
  *) exit 1 ;;
esac
T
chmod +x "$W/bin/tailscale"
export PATH="$W/bin:$PATH"
status() { # status REDE_DO_127.0.0.1
  cat > "$W/status.json" <<J
{"Self":{"HostName":"vps","UserID":1,"TailscaleIPs":["100.64.0.1"]},
 "User":{"1":{"LoginName":"suporte"},"2":{"LoginName":"$1"},"3":{"LoginName":"loja1"}},
 "Peer":{"a":{"HostName":"pc-suporte","UserID":2,"Online":true,"TailscaleIPs":["127.0.0.1","fd7a::1"]},
         "b":{"HostName":"caixa-01","UserID":3,"Online":true,"TailscaleIPs":["127.0.0.2"]}}}
J
}
export FAKE_TS_STATUS="$W/status.json"
porta_livre() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])'; }
espera_porta() { for _ in $(seq 1 100); do (exec 3<>"/dev/tcp/$1/$2") 2>/dev/null && return 0; sleep 0.1; done; return 1; }

# ---------- serviço que recebe ----------
status suporte
P="$(porta_livre)"
export RGCONNECT_ARQUIVOS_PORTA="$P"
RCV="$W/recebidos"
RGCONNECT_ARQUIVOS_REDES="Suporte" RGCONNECT_ARQUIVOS_PASTA="$RCV" FAKE_TS_IP=127.0.0.1 \
  python3 "$PY" receber > "$W/servico.log" 2>&1 &
PIDS+=($!)
espera_porta 127.0.0.1 "$P" || { cat "$W/servico.log"; falha "o serviço subiu"; exit 1; }
ok "o serviço sobe e escuta no IP da VPN"
confere 'grep -q "recebendo arquivos em 127.0.0.1:$P" "$W/servico.log"' "o serviço escuta no IP informado pela VPN, não em todos"

printf 'conteudo de teste\n' > "$W/relatorio.txt"
out="$(python3 "$PY" enviar "$W/relatorio.txt" 127.0.0.1 2>&1)" || true
confere '[[ "$out" == *"entregue"* ]] && cmp -s "$W/relatorio.txt" "$RCV/relatorio.txt"' "mandar para o servidor: o arquivo chega igual"
confere '[[ "$(stat -c %a "$RCV/relatorio.txt")" == 640 ]]' "o arquivo recebido não fica aberto para todos (640)"
out="$(python3 "$PY" enviar "$W/relatorio.txt" 127.0.0.1 2>&1)" || true
confere '[[ -f "$RCV/relatorio (2).txt" ]] && [[ "$out" == *"relatorio (2).txt"* ]]' "mesmo nome de novo: vira 'relatorio (2).txt', nunca substitui"

# cabeçalhos feitos à mão (nome perigoso, SHA errado, tamanho demais, lixo)
manual() { # manual CABECALHO CONTEUDO -> imprime as respostas
  python3 - "$P" "$1" "$2" <<'M'
import socket, sys
s = socket.create_connection(("127.0.0.1", int(sys.argv[1])), timeout=5)
s.sendall((sys.argv[2] + "\n").encode())
f = s.makefile("rb")
try:
    r = f.readline().decode().strip()
    print(r)
    if r == "OK":
        s.sendall(sys.argv[3].encode())
        print(f.readline().decode().strip())
except OSError as e:
    print("ERRO", e)
M
}
sha_de() { printf '%s' "$1" | sha256sum | cut -d' ' -f1; }
r="$(manual "RGCF1 {\"name\":\"../../etc/cron.d/x\",\"size\":3,\"sha256\":\"$(sha_de abc)\",\"from\":\"t\"}" abc)"
confere '[[ "$r" == *"DONE x"* && -f "$RCV/x" && ! -e "$W/etc" ]]' "nome com pastas (../../etc/...) fica só com o nome, dentro da pasta"
r="$(manual "RGCF1 {\"name\":\".bashrc\",\"size\":3,\"sha256\":\"$(sha_de abc)\",\"from\":\"t\"}" abc)"
confere '[[ "$r" == *"DONE _.bashrc"* ]]' "nome que começa com ponto não vira arquivo escondido"
r="$(manual "RGCF1 {\"name\":\"errado.txt\",\"size\":3,\"sha256\":\"$(sha_de xyz)\",\"from\":\"t\"}" abc)"
confere '[[ "$r" == *"NO o arquivo chegou diferente"* && ! -e "$RCV/errado.txt" ]]' "SHA-256 diferente: recusa e não grava"
confere '[[ -z "$(find "$RCV" -name "*.parcial")" ]]' "nenhum .parcial fica para trás"
r="$(manual "RGCF1 {\"name\":\"grande.iso\",\"size\":5000000000,\"sha256\":\"$(sha_de abc)\",\"from\":\"t\"}" abc)"
confere '[[ "$r" == "NO o arquivo passa de 4 GB" ]]' "mais de 4 GB: recusa antes de receber"
r2="$(manual "GET / HTTP/1.1" "")"
confere '[[ "$r2" == "NO envio inválido" ]]' "conexão que não é do RGConnect: recusa"

# quem manda: só as redes permitidas
status loja1
out="$(python3 "$PY" enviar "$W/relatorio.txt" 127.0.0.1 2>&1)" && falha "máquina de loja conseguiu mandar" || true
confere '[[ "$out" == *"só a equipe de suporte"* && ! -f "$RCV/relatorio (3).txt" ]]' "máquina de outra rede (loja): recusa"
cat > "$W/status.json" <<J
{"Self":{"HostName":"vps","UserID":1},"User":{"1":{"LoginName":"suporte"}},"Peer":{}}
J
out="$(python3 "$PY" enviar "$W/relatorio.txt" 127.0.0.1 2>&1)" || true
confere '[[ "$out" == *"não é uma máquina da VPN"* ]]' "IP que não é da VPN: recusa"
status "suporte@rgconnect"
out="$(python3 "$PY" enviar "$W/relatorio.txt" 127.0.0.1 2>&1)" || true
confere '[[ "$out" == *"entregue"* ]]' "rede mostrada com @ (suporte@...) também vale"
status suporte

# ---------- backup do banco das lojas (cabeçalho "kind":"pgbackup", cifrado com age ao chegar) ----------
backup_manual() { # backup_manual PORTA IP_DE_ORIGEM BANCO CONTEUDO [SHA] -> imprime as respostas
  python3 - "$1" "$2" "$3" "$4" "${5:-}" <<'M'
import hashlib, json, socket, sys
porta, origem, banco, conteudo, sha = int(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4].encode(), sys.argv[5]
s = socket.create_connection(("127.0.0.1", porta), timeout=10, source_address=(origem, 0))
cab = {"name": banco + ".dump", "size": len(conteudo), "sha256": sha or hashlib.sha256(conteudo).hexdigest(), "from": "CAIXA-01", "kind": "pgbackup", "db": banco}
s.sendall(("RGCF1 " + json.dumps(cab) + "\n").encode())
f = s.makefile("rb")
r = f.readline().decode().strip()
print(r)
if r == "OK":
    s.sendall(conteudo)
    print(f.readline().decode().strip())
M
}
if command -v age >/dev/null && command -v age-keygen >/dev/null; then
  age-keygen -o "$W/chave.txt" 2>/dev/null
  PUB="$(age-keygen -y "$W/chave.txt")"
  PB="$(porta_livre)"
  BKP="$W/backups-lojas"
  status suporte
  RGCONNECT_ARQUIVOS_PORTA="$PB" RGCONNECT_ARQUIVOS_REDES=suporte RGCONNECT_ARQUIVOS_PASTA="$RCV" RGCONNECT_BACKUP_AGE="$PUB" \
    RGCONNECT_BACKUP_PASTA="$BKP" RGCONNECT_BACKUP_MANTER=3 FAKE_TS_IP=127.0.0.1 python3 "$PY" receber > "$W/servico-bkp.log" 2>&1 &
  PIDS+=($!)
  espera_porta 127.0.0.1 "$PB" || { cat "$W/servico-bkp.log"; falha "o serviço com backup subiu"; }
  confere 'grep -q "backup do banco das lojas: ligado, cifrado com age" "$W/servico-bkp.log"' "o serviço diz que recebe o backup do banco"
  r="$(backup_manual "$PB" 127.0.0.2 'nca_adm' 'DUMP-SECRETO-DO-BANCO-1')"
  arq="$(find "$BKP/loja1/caixa-01" -name '*-nca_adm.dump.age' | head -n1)"
  confere '[[ "$r" == *"DONE "*"-nca_adm.dump.age"* && -n "$arq" ]]' "máquina de loja manda o backup: fica em REDE/MAQUINA/data-banco.dump.age"
  confere '[[ "$(age -d -i "$W/chave.txt" "$arq")" == "DUMP-SECRETO-DO-BANCO-1" ]]' "o arquivo guardado abre com a chave privada e é igual ao enviado"
  confere '! grep -rq "DUMP-SECRETO" "$BKP" && [[ -z "$(find "$BKP" -name "*.parcial")" ]]' "o conteúdo aberto nunca fica no disco do servidor"
  confere '[[ "$(stat -c %a "$arq")" == 600 && "$(stat -c %a "$BKP/loja1/caixa-01")" == 700 ]]' "backup só o root lê (600, pasta 700)"
  r="$(backup_manual "$PB" 127.0.0.2 '../../etc/x' 'abc')"
  confere '[[ -z "$(find "$W" -path "*etc*x*.dump.age" -not -path "$BKP/*")" && -n "$(find "$BKP/loja1/caixa-01" -name "*-etc_x.dump.age")" ]]' "nome do banco com pastas: fica só o nome, dentro da pasta da máquina"
  r="$(backup_manual "$PB" 127.0.0.2 'nca_adm' 'abc' "$(sha_de xyz)")"
  confere '[[ "$r" == *"NO o backup chegou diferente"* ]]' "backup com SHA-256 diferente: recusa"
  for i in 1 2 3; do backup_manual "$PB" 127.0.0.2 "banco$i" "conteudo $i" >/dev/null; done
  confere '[[ "$(find "$BKP/loja1/caixa-01" -name "*.dump.age" | wc -l)" == 3 && -n "$(find "$BKP/loja1/caixa-01" -name "*-banco3.dump.age")" ]]' "guarda só os mais novos de cada máquina (3 neste teste, 7 no padrão)"
  confere '[[ -z "$(find "$BKP/loja1/caixa-01" -name "*-nca_adm.dump.age")" ]]' "os mais velhos são apagados"
  r="$(backup_manual "$PB" 127.0.0.2 'vazio' '')"
  confere '[[ "$r" == "NO o backup veio vazio" ]]' "backup vazio: recusa"
  # o resto continua igual: loja não manda arquivo comum
  r="$(python3 - "$PB" <<'M'
import hashlib, json, socket, sys
s = socket.create_connection(("127.0.0.1", int(sys.argv[1])), timeout=5, source_address=("127.0.0.2", 0))
s.sendall(("RGCF1 " + json.dumps({"name": "x.txt", "size": 3, "sha256": hashlib.sha256(b"abc").hexdigest(), "from": "c"}) + "\n").encode())
print(s.makefile("rb").readline().decode().strip())
M
)"
  confere '[[ "$r" == *"só a equipe de suporte"* ]]' "máquina de loja ainda não manda arquivo comum (só o backup)"
  r="$(backup_manual "$P" 127.0.0.2 'nca_adm' 'abc')"
  confere '[[ "$r" == *"não recebe backup do banco"* ]]' "serviço sem a chave age: recusa o backup"
  out="$(RGCONNECT_ARQUIVOS_REDES=suporte RGCONNECT_BACKUP_AGE=chave-ruim FAKE_TS_IP=127.0.0.1 python3 "$PY" receber 2>&1)" && falha "subiu com chave ruim" || true
  confere '[[ "$out" == *"chave pública age"* ]]' "chave age inválida: não sobe"
else
  echo "aviso: sem age, não conferi o backup do banco das lojas (o CI confere)"
fi

# ---------- serviço: configurações recusadas ----------
out="$(RGCONNECT_ARQUIVOS_REDES='' python3 "$PY" receber 2>&1)" && falha "subiu sem redes" || true
confere '[[ "$out" == *"RGCONNECT_ARQUIVOS_REDES"* ]]' "sem redes permitidas: não sobe"
out="$(RGCONNECT_ARQUIVOS_REDES=suporte FAKE_TS_IP='' python3 "$PY" receber 2>&1)" && falha "subiu sem VPN" || true
confere '[[ "$out" == *"VPN deste servidor não está conectada"* ]]' "sem IP da VPN: não sobe"
out="$(RGCONNECT_ARQUIVOS_REDES=suporte RGCONNECT_ARQUIVOS_IP=0.0.0.0 python3 "$PY" receber 2>&1)" && falha "subiu em 0.0.0.0" || true
confere '[[ "$out" == *"não escuto em todos"* ]]' "nunca escuta em 0.0.0.0"

# ---------- mandar do servidor para uma máquina ----------
out="$(python3 "$PY" enviar "$W/relatorio.txt" maquina-que-nao-existe 2>&1)" && falha "achou máquina inexistente" || true
confere '[[ "$out" == *"não achei a máquina"* ]]' "máquina com nome desconhecido: avisa"
out="$(python3 "$PY" redes 2>&1)"
confere '[[ "$out" == *"rede: suporte"* && "$out" == *"caixa-01"* && "$out" == *"loja1"* ]]' "'redes' mostra a rede do servidor e as máquinas"
P2="$(porta_livre)"
out="$(RGCONNECT_ARQUIVOS_PORTA="$P2" python3 "$PY" enviar "$W/relatorio.txt" caixa-01 2>&1)" && falha "entregou sem ninguém escutando" || true
confere '[[ "$out" == *"não respondeu"* ]]' "máquina sem o app escutando: avisa como o app avisa"

# ---------- com o app Windows de verdade (FileTransfer.cs, pelo mono) ----------
if command -v mcs >/dev/null && command -v mono >/dev/null; then
  A="$ROOT/windows-app/RGConnectTray"
  API=/usr/lib/mono/4.8-api
  mcs -nologo -target:exe -out:"$W/app.exe" -nostdlib -lib:"$API" -r:mscorlib.dll -r:System.dll -r:System.Core.dll \
    -r:System.Drawing.dll -r:System.Windows.Forms.dll -r:System.Web.Extensions.dll \
    "$ROOT/scripts/testes/arquivos-app.cs" "$A/Json.cs" "$A/AppConfig.cs" "$A/TailscaleClient.cs" "$A/Routes.cs" "$A/LocalLan.cs" \
    "$A/Updater.cs" "$A/SelfInstall.cs" "$A/AppInfo.cs" "$A/PanelApi.cs" "$A/Diagnostics.cs" "$A/Migration.cs" "$A/Connectivity.cs" \
    "$A/UpdateKey.cs" "$A/OsSupport.cs" "$A/Inventory.cs" "$A/WakeOnLan.cs" "$A/FileTransfer.cs" "$A/Metrics.cs" "$A/ExitNode.cs" "$A/HelpDesk.cs" "$A/LanCheck.cs" "$A/SpeedTest.cs" "$A/Reboot.cs" "$A/Screenshot.cs" "$A/Consent.cs" "$A/QuickActions.cs" "$A/Chat.cs" "$A/WinEvents.cs" "$A/Peripherals.cs" "$A/ScriptRunner.cs" "$A/Installer.cs" "$A/PgBackup.cs"
  head -c 3000000 /dev/urandom > "$W/planilha de preços.xlsx"
  out="$(HOME="$W" mono "$W/app.exe" enviar 127.0.0.1 "$P" "$W/planilha de preços.xlsx" 2>&1)" || true
  confere '[[ "$out" == "DONE planilha de preços.xlsx" ]] && cmp -s "$W/planilha de preços.xlsx" "$RCV/planilha de preços.xlsx"' \
    "app Windows manda para o servidor (3 MB, nome com acento): chega igual"
  confere 'grep -q "recebido planilha de preços.xlsx (3000000 bytes) de PC-SUPORTE (127.0.0.1)" "$W/servico.log"' "o registro do serviço diz o que chegou e de quem"
  if [[ -n "${PB:-}" ]]; then
    head -c 200000 /dev/urandom > "$W/nca.dump"
    out="$(HOME="$W" mono "$W/app.exe" backup 127.0.0.1 "$PB" "$W/nca.dump" nca_adm 2>&1)" || true
    arq="$(find "$BKP/suporte/pc-suporte" -name '*-nca_adm.dump.age' 2>/dev/null | head -n1)"
    confere '[[ "$out" == "DONE "*"-nca_adm.dump.age" && -n "$arq" ]] && age -d -i "$W/chave.txt" "$arq" | cmp -s - "$W/nca.dump"' \
      "app Windows manda o backup do banco (cabeçalho pgbackup): chega cifrado e abre igual"
  fi
  status loja1
  out="$(HOME="$W" mono "$W/app.exe" enviar 127.0.0.1 "$P" "$W/relatorio.txt" 2>&1)" || true
  confere '[[ "$out" == "ERRO A máquina recusou: só a equipe de suporte pode mandar arquivos para o servidor." ]]' "o app mostra a recusa do servidor com o motivo"
  status suporte

  P3="$(porta_livre)"
  mkdir -p "$W/pc"
  HOME="$W" mono "$W/app.exe" receber 127.0.0.2 "$P3" "$W/pc" > "$W/pc.log" 2>&1 &
  PIDS+=($!)
  espera_porta 127.0.0.2 "$P3" || falha "o app subiu para receber"
  out="$(RGCONNECT_ARQUIVOS_PORTA="$P3" python3 "$PY" enviar "$W/planilha de preços.xlsx" caixa-01 2>&1)" || true
  sleep 1
  confere '[[ "$out" == *"entregue em caixa-01"* ]] && cmp -s "$W/planilha de preços.xlsx" "$W/pc/planilha de preços.xlsx"' \
    "servidor manda para o app Windows (pelo nome da máquina): chega igual"
  confere 'grep -q "RECEBIDO .* de vps" "$W/pc.log"' "o app mostra que veio do servidor (vps)"
else
  echo "aviso: sem mono, não conferi com o código do app Windows (o CI confere no job exe-confere)"
fi

# ---------- arquivos-configurar.sh (systemctl, ufw e journalctl falsos) ----------
cat > "$W/bin/systemctl" <<'T'
#!/usr/bin/env bash
echo "$*" >> "$FAKE_LOG"
[[ "$1" == "is-active" ]] && exit "${FAKE_ATIVO:-0}"
exit 0
T
cat > "$W/bin/ufw" <<'T'
#!/usr/bin/env bash
if [[ "$1" == "status" ]]; then echo "Status: active"; else echo "ufw $*" >> "$FAKE_LOG"; fi
T
printf '#!/usr/bin/env bash\necho "registro falso do serviço"\n' > "$W/bin/journalctl"
chmod +x "$W/bin/systemctl" "$W/bin/ufw" "$W/bin/journalctl"
export FAKE_LOG="$W/sys.log" RGCONNECT_SEM_ROOT=1 RGCONNECT_ESPERA=0 FAKE_TS_IP=100.64.0.1
export RGCONNECT_ETC="$W/etc" RGCONNECT_UNIT_DIR="$W/unit" RGCONNECT_BIN_DIR="$W/usrbin" RGCONNECT_ARQUIVOS_PASTA="$W/vps-recebidos"
export RGCONNECT_BACKUP_PASTA="$W/vps-backups" RGCONNECT_DOTENV="$W/dotenv"
mkdir -p "$W/etc" "$W/unit" "$W/usrbin"
CFG="$ROOT/scripts/arquivos-configurar.sh"
UNITF="$W/unit/rgconnect-arquivos.service"; ENVF="$W/etc/rgconnect-arquivos.env"

out="$("$CFG" suporte 2>&1)" || falha "configurar: $out"
confere 'grep -q "^RGCONNECT_ARQUIVOS_REDES=suporte$" "$ENVF" && [[ "$(stat -c %a "$ENVF")" == 600 ]]' "configurar grava as redes (arquivo 600)"
confere 'grep -q "ExecStart=/usr/bin/env python3 $ROOT/scripts/rgconnect-arquivos.py receber" "$UNITF"' "o serviço roda o rgconnect-arquivos.py do repositório"
confere 'grep -q "^ProtectSystem=strict$" "$UNITF" && grep -q "^ReadWritePaths=$W/vps-recebidos $W/vps-backups -/run/tailscale$" "$UNITF"' "o serviço só escreve na pasta dos recebidos e na dos backups do banco"
confere 'grep -q "^RGCONNECT_BACKUP_AGE=$" "$ENVF" && [[ "$out" == *"Backup do banco das lojas: desligado"* ]]' "sem BACKUP_AGE_RECIPIENT no .env: backup do banco desligado, e diz como ligar"
confere '[[ -d "$W/vps-backups" && "$(stat -c %a "$W/vps-backups")" == 700 ]]' "a pasta dos backups do banco é criada (700)"
confere '[[ "$(readlink "$W/usrbin/rgconnect-arquivos")" == "$ROOT/scripts/rgconnect-arquivos.py" ]]' "o comando rgconnect-arquivos fica disponível"
confere '[[ -d "$W/vps-recebidos" && "$(stat -c %a "$W/vps-recebidos")" == 750 ]]' "a pasta dos recebidos é criada (750)"
confere 'grep -q "enable rgconnect-arquivos" "$FAKE_LOG" && grep -q "restart rgconnect-arquivos" "$FAKE_LOG"' "o serviço é ligado e iniciado"
confere 'grep -q "ufw allow in on tailscale0 to any port 41680 proto tcp" "$FAKE_LOG"' "ufw: libera a porta só na interface da VPN"
confere '[[ "$out" == *"100.64.0.1:41680"* ]]' "a mensagem final diz o IP da VPN e a porta"

antes="$(cat "$ENVF" "$UNITF" | sha256sum)"
"$CFG" suporte >/dev/null 2>&1 || falha "configurar de novo"
confere '[[ "$(cat "$ENVF" "$UNITF" | sha256sum)" == "$antes" ]]' "rodar de novo não muda nada (idempotente)"

out="$(FAKE_ATIVO=3 "$CFG" outra-rede 2>&1)" && falha "não voltou atrás" || true
confere 'grep -q "^RGCONNECT_ARQUIVOS_REDES=suporte$" "$ENVF" && [[ "$(cat "$ENVF" "$UNITF" | sha256sum)" == "$antes" ]]' "serviço não sobe: volta para a configuração anterior"
confere '[[ "$out" == *"voltando como estava"* && "$out" == *"registro falso"* ]]' "serviço não sobe: avisa e mostra o registro"

# o configurar só confere que o age existe; sem ele instalado (job exe-confere), um falso basta
command -v age >/dev/null || { printf '#!/usr/bin/env bash\nexit 0\n' > "$W/bin/age"; chmod +x "$W/bin/age"; }
printf 'OUTRA=1\nBACKUP_AGE_RECIPIENT=age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq\n' > "$W/dotenv"
out="$("$CFG" suporte 2>&1)" || falha "configurar com a chave age: $out"
confere 'grep -q "^RGCONNECT_BACKUP_AGE=age1q*$" "$ENVF" && grep -q "^RGCONNECT_BACKUP_PASTA=$W/vps-backups$" "$ENVF"' "com BACKUP_AGE_RECIPIENT no .env: o serviço recebe a chave"
confere '[[ "$out" == *"Backup do banco das lojas: ligado"* && "$out" == *"BACKUP_SERVIDOR_IP=100.64.0.1"* ]]' "diz que ligou e qual BACKUP_SERVIDOR_IP pôr no .env"
echo "BACKUP_SERVIDOR_IP=100.64.0.1" >> "$W/dotenv"
out="$("$CFG" suporte 2>&1)" || falha "configurar de novo com a chave"
confere '[[ "$out" != *"ponha BACKUP_SERVIDOR_IP"* ]]' "com BACKUP_SERVIDOR_IP já no .env: não pede de novo"
printf 'BACKUP_AGE_RECIPIENT=nao-e-chave\n' > "$W/dotenv"
out="$("$CFG" suporte 2>&1)" && falha "aceitou chave age inválida" || true
confere '[[ "$out" == *"não parece uma chave pública age"* ]]' "chave age inválida no .env: recusa configurar"
rm -f "$W/dotenv"
"$CFG" suporte >/dev/null 2>&1 || falha "configurar sem .env"

out="$("$CFG" 'suporte;rm -rf /' 2>&1)" && falha "aceitou nome de rede inválido" || true
confere '[[ "$out" == *"nome de rede inválido"* ]]' "nome de rede com caracteres estranhos: recusa"
out="$(FAKE_TS_IP='' "$CFG" suporte 2>&1)" && falha "configurou sem VPN" || true
confere '[[ "$out" == *"VPN deste servidor não está conectada"* ]]' "sem VPN no servidor: recusa configurar"

"$CFG" --remover >/dev/null 2>&1 || falha "remover"
confere '[[ ! -e "$UNITF" && ! -e "$ENVF" && ! -e "$W/usrbin/rgconnect-arquivos" && -d "$W/vps-recebidos" ]]' "--remover tira o serviço e mantém os arquivos recebidos"
confere 'grep -q "ufw delete allow in on tailscale0" "$FAKE_LOG"' "--remover fecha a porta no ufw"
: > "$FAKE_LOG"
out="$(FAKE_ATIVO=3 "$CFG" suporte 2>&1)" && falha "não voltou atrás na primeira instalação" || true
confere '[[ ! -e "$UNITF" && ! -e "$ENVF" && ! -e "$W/usrbin/rgconnect-arquivos" ]]' "primeira instalação que falha: não deixa nada para trás"
confere '! grep -q "ufw allow" "$FAKE_LOG"' "primeira instalação que falha: não abre o firewall"

if [[ $falhas -gt 0 ]]; then echo "$falhas teste(s) falharam." >&2; exit 1; fi
echo "Todos os testes dos arquivos pela VPN no servidor passaram."

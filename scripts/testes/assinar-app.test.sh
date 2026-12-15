#!/usr/bin/env bash
# Testa scripts/assinar-app.sh numa cópia temporária (chave descartável, nada do repositório é alterado).
# Uso: ./scripts/testes/assinar-app.test.sh
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fails=0
check() { if [[ "$1" == "0" ]]; then echo "ok   $2"; else echo "FAIL $2"; fails=$((fails + 1)); fi; }
yn() { if "$@" >/dev/null 2>&1; then echo 0; else echo 1; fi; }
no() { if "$@" >/dev/null 2>&1; then echo 1; else echo 0; fi; }

W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
mkdir -p "$W/repo/windows-app/RGConnectTray" "$W/repo/panel/clients/windows"
cp "$ROOT/windows-app/RGConnectTray/UpdateKey.cs" "$W/repo/windows-app/RGConnectTray/"
head -c 4096 /dev/urandom > "$W/repo/panel/clients/windows/RGConnect.exe"
echo 1.5.0 > "$W/repo/panel/clients/windows/RGConnect.version"
export RGCONNECT_RAIZ="$W/repo" RGCONNECT_CHAVE="$W/chave/privada.pem"
S="$ROOT/scripts/assinar-app.sh"
KEY_CS="$W/repo/windows-app/RGConnectTray/UpdateKey.cs"
SIG="$W/repo/panel/clients/windows/RGConnect.sig"

check "$(no "$S" assinar)" "assinar sem chave falha"
check "$(yn "$S" gerar)" "gerar cria a chave"
check "$(yn test "$(stat -c %a "$RGCONNECT_CHAVE")" = 600)" "chave privada só para o dono (600)"
check "$(yn grep -q '<RSAKeyValue><Modulus>[A-Za-z0-9+/=]*</Modulus><Exponent>AQAB</Exponent></RSAKeyValue>' "$KEY_CS")" "UpdateKey.cs recebe a chave pública"
check "$(no grep -q 'PRIVATE' "$KEY_CS")" "UpdateKey.cs não leva nada da chave privada"
antes="$(sha256sum "$RGCONNECT_CHAVE" "$KEY_CS")"
check "$(yn "$S" gerar)" "gerar de novo não falha"
check "$(yn test "$antes" = "$(sha256sum "$RGCONNECT_CHAVE" "$KEY_CS")")" "gerar de novo não troca a chave (idempotente)"
check "$(yn "$S" assinar)" "assinar"
check "$(yn "$S" conferir)" "assinatura confere"
printf 'x' >> "$W/repo/panel/clients/windows/RGConnect.exe"
check "$(no "$S" conferir)" "exe alterado: assinatura não confere"
echo 1.5.1 > "$W/repo/panel/clients/windows/RGConnect.version"
check "$(yn "$S" assinar)" "assinar de novo (versão nova)"
check "$(yn "$S" conferir)" "assinatura nova confere"
check "$(no test -e "$SIG.antes")" "sem sobras de arquivo temporário"
cp "$KEY_CS" "$W/key.bak"
sed -i 's|<Modulus>[^<]*</Modulus>|<Modulus>AAAA</Modulus>|' "$KEY_CS"
check "$(no "$S" assinar)" "chave pública do app diferente da chave: recusa assinar"
cp "$W/key.bak" "$KEY_CS"

echo
if [[ $fails -eq 0 ]]; then echo "TODOS OS TESTES PASSARAM"; else echo "$fails FALHA(S)"; exit 1; fi

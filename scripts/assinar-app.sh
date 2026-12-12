#!/usr/bin/env bash
# Assinatura das versões do app Windows (atualização automática sem perguntar).
#
# O app só se atualiza sozinho quando a versão publicada pelo painel vem assinada com a chave privada cuja chave pública
# está embutida no app (windows-app/RGConnectTray/UpdateKey.cs). Sem chave embutida, o app continua avisando e perguntando.
#
#   ./scripts/assinar-app.sh gerar     cria a chave (fora do repositório) e grava a chave pública em UpdateKey.cs
#   ./scripts/assinar-app.sh assinar   assina panel/clients/windows/RGConnect.exe + RGConnect.version (gera RGConnect.sig)
#   ./scripts/assinar-app.sh conferir  confere o RGConnect.sig com a chave
#
# A chave privada fica em $RGCONNECT_CHAVE (padrão: ~/.rgconnect-assinatura/chave-privada.pem). Guarde uma cópia em
# lugar seguro e NUNCA coloque no repositório: quem tiver a chave consegue publicar versões que os apps instalam sozinhos.
# Rode no seu computador (onde você compila o app), não no VPS.
set -euo pipefail

ROOT="$(cd "${RGCONNECT_RAIZ:-$(dirname "$0")/..}" && pwd)"
CHAVE="${RGCONNECT_CHAVE:-$HOME/.rgconnect-assinatura/chave-privada.pem}"
KEY_CS="$ROOT/windows-app/RGConnectTray/UpdateKey.cs"
CLIENTS="$ROOT/panel/clients/windows"
EXE="$CLIENTS/RGConnect.exe"
VERSION_FILE="$CLIENTS/RGConnect.version"
SIG="$CLIENTS/RGConnect.sig"

erro() { echo "Erro: $*" >&2; exit 1; }
command -v openssl >/dev/null || erro "falta o openssl."
command -v perl >/dev/null || erro "falta o perl."

# hexadecimal -> base64 (sem quebras de linha)
hex_base64() { perl -e 'print pack("H*", $ARGV[0])' "$1" | openssl base64 -A; }

chave_publica_xml() {
  local mod exp
  mod="$(openssl rsa -in "$CHAVE" -noout -modulus 2>/dev/null | sed 's/^Modulus=//')"
  [[ -n "$mod" ]] || erro "não consegui ler a chave $CHAVE."
  exp="$(openssl rsa -in "$CHAVE" -noout -text 2>/dev/null | grep -o 'publicExponent: [0-9]*' | grep -o '[0-9]*$')"
  [[ "$exp" == "65537" ]] || erro "expoente inesperado na chave ($exp)."
  echo "<RSAKeyValue><Modulus>$(hex_base64 "$mod")</Modulus><Exponent>AQAB</Exponent></RSAKeyValue>"
}

grava_key_cs() {
  local xml tmp
  xml="$(chave_publica_xml)"
  tmp="$(mktemp "$KEY_CS.XXXXXX")"
  sed "s|public const string PublicKeyXml = \".*\";|public const string PublicKeyXml = \"$xml\";|" "$KEY_CS" > "$tmp"
  grep -q "$xml" "$tmp" || { rm -f "$tmp"; erro "não consegui gravar a chave pública em $KEY_CS."; }
  if cmp -s "$tmp" "$KEY_CS"; then rm -f "$tmp"; echo "UpdateKey.cs já tem esta chave pública."; return; fi
  cp "$KEY_CS" "$KEY_CS.antes"
  mv "$tmp" "$KEY_CS"
  rm -f "$KEY_CS.antes"
  echo "Chave pública gravada em windows-app/RGConnectTray/UpdateKey.cs."
  echo "Agora aumente a versão em AppInfo.cs, rode windows-app/build-linux.sh, depois ./scripts/assinar-app.sh assinar, e faça o commit."
}

mensagem() {
  local versao sha
  [[ -f "$EXE" && -f "$VERSION_FILE" ]] || erro "falta $EXE ou $VERSION_FILE (rode windows-app/build-linux.sh)."
  versao="$(tr -d '[:space:]' < "$VERSION_FILE")"
  sha="$(sha256sum "$EXE" | cut -d' ' -f1)"
  printf 'RGConnect|%s|%s' "$versao" "$sha"
}

case "${1:-}" in
  gerar)
    if [[ -f "$CHAVE" ]]; then
      echo "A chave já existe em $CHAVE (não vou trocar: os apps instalados conferem com ela)."
    else
      mkdir -p "$(dirname "$CHAVE")"
      chmod 700 "$(dirname "$CHAVE")"
      (umask 077; openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out "$CHAVE" 2>/dev/null)
      chmod 600 "$CHAVE"
      echo "Chave privada criada em $CHAVE. Guarde uma cópia em lugar seguro (fora do repositório)."
    fi
    grava_key_cs
    ;;
  assinar)
    [[ -f "$CHAVE" ]] || erro "não achei a chave em $CHAVE (rode: ./scripts/assinar-app.sh gerar)."
    grep -q "$(chave_publica_xml)" "$KEY_CS" || erro "a chave pública de UpdateKey.cs não é desta chave: o app não aceitaria a assinatura."
    tmp="$(mktemp "$SIG.XXXXXX")"
    trap 'rm -f "$tmp"' EXIT
    mensagem | openssl dgst -sha256 -sign "$CHAVE" | openssl base64 -A > "$tmp"
    [[ -s "$tmp" ]] || erro "a assinatura saiu vazia."
    [[ -f "$SIG" ]] && cp "$SIG" "$SIG.antes"
    mv "$tmp" "$SIG"
    trap - EXIT
    rm -f "$SIG.antes"
    echo "Assinado: $(mensagem)"
    echo "Arquivo: panel/clients/windows/RGConnect.sig (faça o commit junto com o exe)."
    ;;
  conferir)
    [[ -f "$CHAVE" ]] || erro "não achei a chave em $CHAVE."
    [[ -f "$SIG" ]] || erro "não há $SIG."
    pub="$(mktemp)"; bin="$(mktemp)"
    trap 'rm -f "$pub" "$bin"' EXIT
    openssl rsa -in "$CHAVE" -pubout -out "$pub" 2>/dev/null
    openssl base64 -d -A -in "$SIG" -out "$bin"
    if mensagem | openssl dgst -sha256 -verify "$pub" -signature "$bin" >/dev/null 2>&1; then
      echo "Assinatura confere com $(mensagem)."
    else
      erro "a assinatura NÃO confere com o exe e a versão atuais (assine de novo)."
    fi
    ;;
  *)
    sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
    exit 1
    ;;
esac

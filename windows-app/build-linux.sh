#!/usr/bin/env bash
# Compila o RGConnect.exe no Linux usando o compilador do Mono e os assemblies de
# referência do .NET Framework 4.8. O exe gerado roda em Windows 10/11 sem instalar nada.
#   sudo apt install mono-devel
#   ./build-linux.sh
# O resultado é copiado para panel/clients/windows/RGConnect.exe, que o painel serve em /download/RGConnect.exe.
set -euo pipefail
cd "$(dirname "$0")"

API=/usr/lib/mono/4.8-api
[[ -d "$API" ]] || { echo "Instale o mono-devel (falta $API)." >&2; exit 1; }

[[ -f RGConnectTray/rgconnect.ico ]] || python3 make_icon.py

mkdir -p bin
mcs -nologo -target:winexe -optimize+ -debug- \
  -out:bin/RGConnect.exe \
  -win32icon:RGConnectTray/rgconnect.ico \
  -nostdlib -lib:"$API" \
  -r:mscorlib.dll -r:System.dll -r:System.Core.dll -r:System.Drawing.dll \
  -r:System.Windows.Forms.dll -r:System.Web.Extensions.dll \
  RGConnectTray/*.cs

cp bin/RGConnect.exe ../panel/clients/windows/RGConnect.exe
# versão publicada pelo painel em /api/public/app (os apps instalados comparam e se atualizam)
grep -oP 'Version = "\K[0-9.]+' RGConnectTray/AppInfo.cs > ../panel/clients/windows/RGConnect.version
echo "versão: $(cat ../panel/clients/windows/RGConnect.version)"
ls -l bin/RGConnect.exe
sha256sum bin/RGConnect.exe

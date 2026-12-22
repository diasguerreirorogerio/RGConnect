#!/usr/bin/env bash
# Roda os testes do núcleo do app no Linux (precisa do mono-devel).
set -euo pipefail
cd "$(dirname "$0")/.."
API=/usr/lib/mono/4.8-api
mkdir -p bin/tests
mcs -nologo -target:exe -out:bin/tests/StatusTest.exe -nostdlib -lib:"$API" \
  -r:mscorlib.dll -r:System.dll -r:System.Core.dll -r:System.Drawing.dll \
  -r:System.Windows.Forms.dll -r:System.Web.Extensions.dll \
  tests/StatusTest.cs RGConnectTray/Json.cs RGConnectTray/AppConfig.cs RGConnectTray/TailscaleClient.cs RGConnectTray/Routes.cs RGConnectTray/LocalLan.cs RGConnectTray/Updater.cs RGConnectTray/SelfInstall.cs RGConnectTray/AppInfo.cs RGConnectTray/PanelApi.cs RGConnectTray/Diagnostics.cs RGConnectTray/Migration.cs RGConnectTray/Connectivity.cs RGConnectTray/UpdateKey.cs RGConnectTray/OsSupport.cs RGConnectTray/Inventory.cs RGConnectTray/WakeOnLan.cs RGConnectTray/FileTransfer.cs RGConnectTray/Metrics.cs RGConnectTray/ExitNode.cs RGConnectTray/HelpDesk.cs RGConnectTray/LanCheck.cs RGConnectTray/SpeedTest.cs RGConnectTray/Reboot.cs RGConnectTray/Screenshot.cs RGConnectTray/Consent.cs RGConnectTray/QuickActions.cs RGConnectTray/Chat.cs RGConnectTray/WinEvents.cs RGConnectTray/Peripherals.cs RGConnectTray/ScriptRunner.cs RGConnectTray/Installer.cs RGConnectTray/PgBackup.cs
cp tests/status-sample.json tests/update-signature.json bin/tests/
# simula o que o painel faz no download: acrescenta a configuração ao final do exe
printf '\n#RGCONNECT-CONFIG#{"panelUrl":"https://vpn.teste.sslip.io","loginServer":"https://hs.teste.sslip.io"}\n' >> bin/tests/StatusTest.exe
HOME=$(mktemp -d) mono bin/tests/StatusTest.exe

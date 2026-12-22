@echo off
rem Assina a versao do app RGConnect de um PR (ou da main) e copia a assinatura.
set PR=
set /p PR="Numero do PR (Enter = main): "
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0rgconnect-assinatura.ps1" assinar -Pr "%PR%"
echo.
pause

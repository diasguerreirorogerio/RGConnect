@echo off
rem Cria a chave de assinatura do RGConnect (uma vez) e copia a parte publica.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0rgconnect-assinatura.ps1" gerar
echo.
pause

# RGConnect - entrar em uma rede (estilo Hamachi) no Windows.
# Uso (PowerShell):  irm __PANEL_URL__/entrar.ps1 | iex
# Sem nenhuma pergunta (varias maquinas, ferramenta de implantacao), num PowerShell de administrador:
#   powershell -NoProfile -ExecutionPolicy Bypass -Command "irm '__PANEL_URL__/entrar.ps1?convite=CODIGO&silencioso=1' | iex"
#   (opcional: &nome=caixa-01; sem ele, usa o nome do computador). Registro em %ProgramData%\RGConnect\instalacao.log.
#   Codigo de saida: 0 entrou, 1 erro, 2 o pedido de entrada nao foi aprovado a tempo.
# Este arquivo e gerado pelo painel; os enderecos abaixo ja vem preenchidos.
# (Mensagens sem acento de proposito, para funcionar em qualquer versao do PowerShell.)

$ErrorActionPreference = 'Stop'
$PanelUrl    = '__PANEL_URL__'
$LoginServer = '__LOGIN_SERVER__'
$Invite      = '__INVITE__'
$Silent      = '__SILENT__' -eq '1'
$HostArg     = '__HOSTNAME__'
$ScriptUrl   = "$PanelUrl/entrar.ps1" + $(if ($Invite) { "?convite=$Invite" } else { '' })
$TsExe       = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'

[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

function Write-Title($t) { Write-Host ''; Write-Host "== $t ==" -ForegroundColor Cyan }
function Write-Ok($t)    { Write-Host $t -ForegroundColor Green }
function Write-Warn2($t) { Write-Host $t -ForegroundColor Yellow }
function Write-Err2($t)  { Write-Host $t -ForegroundColor Red }

# Modo silencioso: sai com o codigo (0 ok, 1 erro, 2 nao aprovado a tempo) para a ferramenta de implantacao saber o resultado.
function Exit-Silent([int]$code) {
    if ($Silent) {
        try { Stop-Transcript | Out-Null } catch { }
        exit $code
    }
}

function Test-Admin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    return (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Install-Tailscale {
    Write-Title 'Instalando o cliente (Tailscale)'
    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } elseif ([Environment]::Is64BitOperatingSystem) { 'amd64' } else { 'x86' }
    $url = "https://pkgs.tailscale.com/stable/tailscale-setup-latest-$arch.msi"
    $msi = Join-Path $env:TEMP "tailscale-setup-$arch.msi"
    Write-Host "Baixando $url"
    $old = $ProgressPreference; $ProgressPreference = 'SilentlyContinue'
    Invoke-WebRequest -Uri $url -OutFile $msi -UseBasicParsing
    $ProgressPreference = $old
    # So instala se a assinatura digital for valida e do editor Tailscale Inc.
    Write-Host 'Conferindo a assinatura do instalador...'
    $sig = Get-AuthenticodeSignature -LiteralPath $msi
    $subject = if ($sig.SignerCertificate) { $sig.SignerCertificate.Subject } else { '' }
    if ($sig.Status -ne 'Valid' -or $subject -notmatch '(^|,\s*)(CN|O)="?Tailscale Inc\."?(,|$)') {
        Remove-Item $msi -ErrorAction SilentlyContinue
        throw "O instalador baixado nao passou na verificacao de assinatura (status: $($sig.Status); editor: $subject). Nada foi instalado. Instale o Tailscale manualmente em tailscale.com/download e rode este script de novo."
    }
    Write-Host 'Instalando (pode levar um minuto)...'
    $p = Start-Process msiexec.exe -ArgumentList "/i `"$msi`" /quiet /norestart" -Wait -PassThru
    Remove-Item $msi -ErrorAction SilentlyContinue
    if ($p.ExitCode -ne 0 -and $p.ExitCode -ne 3010) { throw "Falha na instalacao do Tailscale (codigo $($p.ExitCode))." }
    for ($i = 0; $i -lt 30; $i++) {
        $svc = Get-Service -Name Tailscale -ErrorAction SilentlyContinue
        if ($svc -and $svc.Status -eq 'Running') { break }
        Start-Sleep -Seconds 1
    }
    Write-Ok 'Tailscale instalado.'
}

function Get-ErrorMessage($e) {
    try {
        if ($e.ErrorDetails -and $e.ErrorDetails.Message) {
            $j = $e.ErrorDetails.Message | ConvertFrom-Json
            if ($j.error) { return $j.error }
        }
    } catch { }
    return $e.Exception.Message
}

function Read-Plain($prompt) {
    $sec = Read-Host -Prompt $prompt -AsSecureString
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}

function Join-Network {
    if (-not (Test-Path $TsExe)) { Install-Tailscale }

    Write-Title 'Entrar em uma rede RGConnect'
    $body = @{}
    if ($Invite) {
        Write-Host "Usando o convite $Invite (nao precisa de senha)."
        $body.invite = $Invite
    } else {
        $body.network  = (Read-Host 'Nome da rede').Trim().ToLower()
        $body.password = Read-Plain 'Senha da rede'
    }
    $default = if ($HostArg) { $HostArg } else { $env:COMPUTERNAME.ToLower() }
    $h = if ($Silent) { '' } else { Read-Host "Nome desta maquina na rede [$default]" }
    $body.hostname = if ([string]::IsNullOrWhiteSpace($h)) { $default } else { $h.Trim() }

    try {
        $r = Invoke-RestMethod -Method Post -Uri "$PanelUrl/api/join" -ContentType 'application/json; charset=utf-8' `
            -Body ([Text.Encoding]::UTF8.GetBytes(($body | ConvertTo-Json)))
    } catch {
        Write-Err2 ("Nao foi possivel entrar: " + (Get-ErrorMessage $_))
        Exit-Silent 1
        return
    }

    if ($r.pending) {
        Write-Warn2 "Pedido enviado. Aguardando o administrador aprovar a entrada de '$($r.hostname)' na rede '$($r.network)'..."
        Write-Host '(Deixe esta janela aberta. Pressione Ctrl+C para desistir.)'
        $reqUrl = "$PanelUrl/api/join/requests/$($r.requestId)"
        $headers = @{ 'X-Join-Token' = $r.token }
        $started = Get-Date
        while ($true) {
            Start-Sleep -Seconds 5
            try {
                $s = Invoke-RestMethod -Method Get -Uri $reqUrl -Headers $headers
            } catch {
                Write-Err2 ("Nao foi possivel entrar: " + (Get-ErrorMessage $_))
                Exit-Silent 1
                return
            }
            if (-not $s.pending) { $r = $s; break }
            $min = [int]((Get-Date) - $started).TotalMinutes
            if ($Silent -and $min -ge 30) { Write-Err2 'O pedido de entrada nao foi aprovado em 30 minutos.'; Exit-Silent 2; return }
            Write-Host -NoNewline "`rAinda aguardando ($min min)...   "
        }
        Write-Host ''
        Write-Ok 'Entrada aprovada!'
    }

    Write-Host "Conectando a rede '$($r.network)' como '$($r.hostname)'..."
    & $TsExe up "--login-server=$LoginServer" "--authkey=$($r.authKey)" "--hostname=$($r.hostname)" `
        --unattended --accept-dns=true --accept-routes=true --force-reauth --reset
    if ($LASTEXITCODE -ne 0) { Write-Err2 'O Tailscale retornou erro. Veja a mensagem acima.'; Exit-Silent 1; return }

    Start-Sleep -Seconds 2
    $ip = (& $TsExe ip -4 2>$null | Select-Object -First 1)
    Write-Ok ''
    Write-Ok "Conectado a rede '$($r.network)'."
    Write-Ok "IP desta maquina na rede: $ip"
    Write-Ok "Nome na rede:             $($r.fqdn)"
    Write-Host 'A conexao continua ativa mesmo depois de reiniciar o computador.'

    $ans = if ($Silent) { 'S' } else { Read-Host 'Liberar resposta a ping (ICMP) vinda da rede RGConnect no Firewall do Windows? [S/n]' }
    if ($ans -notmatch '^[nN]') {
        if (-not (Get-NetFirewallRule -DisplayName 'RGConnect - Ping' -ErrorAction SilentlyContinue)) {
            New-NetFirewallRule -DisplayName 'RGConnect - Ping' -Direction Inbound -Protocol ICMPv4 -IcmpType 8 `
                -RemoteAddress '100.64.0.0/10' -Action Allow | Out-Null
        }
        Write-Ok 'Ping liberado para a rede RGConnect.'
    }
}

function Show-Status {
    if (-not (Test-Path $TsExe)) { Write-Warn2 'O cliente ainda nao esta instalado.'; return }
    Write-Title 'Status'
    & $TsExe status
}

function Leave-Network {
    if (-not (Test-Path $TsExe)) { Write-Warn2 'O cliente nao esta instalado.'; return }
    & $TsExe logout
    Write-Ok 'Esta maquina saiu da rede.'
}

# ---------- inicio ----------
if ($Silent) {
    $logDir = Join-Path $env:ProgramData 'RGConnect'
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    try { Start-Transcript -Path (Join-Path $logDir 'instalacao.log') -Append | Out-Null } catch { }
    Write-Host "RGConnect - instalacao silenciosa em $env:COMPUTERNAME ($(Get-Date -Format s))"
    if (-not $Invite) { Write-Err2 'O modo silencioso precisa de um convite valido (?convite=CODIGO&silencioso=1).'; Exit-Silent 1 }
    if (-not (Test-Admin)) { Write-Err2 'O modo silencioso precisa rodar como administrador (ou pela ferramenta de implantacao, como SYSTEM).'; Exit-Silent 1 }
    try { Join-Network } catch { Write-Err2 ("Erro: " + $_.Exception.Message); Exit-Silent 1 }
    Exit-Silent 0
}

if (-not (Test-Admin)) {
    Write-Warn2 'Abrindo o PowerShell como administrador (confirme a janela do Windows)...'
    $cmd = "irm '$ScriptUrl' | iex"
    Start-Process powershell.exe -Verb RunAs -ArgumentList "-NoProfile -ExecutionPolicy Bypass -NoExit -Command $cmd"
    return
}

Write-Host ''
Write-Host '  RGConnect - rede privada' -ForegroundColor Cyan
Write-Host "  Servidor: $PanelUrl"
Write-Host ''
Write-Host '  1) Entrar em uma rede'
Write-Host '  2) Ver status e maquinas conectadas'
Write-Host '  3) Sair da rede'
Write-Host '  0) Fechar'
$op = if ($Invite) { '1' } else { Read-Host 'Escolha' }

try {
    switch ($op) {
        '1' { Join-Network }
        '2' { Show-Status }
        '3' { Leave-Network }
        default { }
    }
} catch {
    Write-Err2 ("Erro: " + $_.Exception.Message)
}

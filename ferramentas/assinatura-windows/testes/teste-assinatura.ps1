# Testa rgconnect-assinatura.ps1 no Windows PowerShell (CI: job "build", windows-latest).
# Confere que a assinatura gerada é aceita pelo próprio app (carrega o RGConnect.exe compilado e chama Updater.VerifySignature).
# Uso: powershell -File ferramentas/assinatura-windows/testes/teste-assinatura.ps1 -Exe caminho/do/RGConnect.exe
param([Parameter(Mandatory = $true)][string]$Exe)

$ErrorActionPreference = 'Stop'
$Pasta = Split-Path -Parent $PSScriptRoot
$Script = Join-Path $Pasta 'rgconnect-assinatura.ps1'
$Exe = (Resolve-Path $Exe).Path
$falhas = 0

function Confere([bool]$ok, [string]$texto) {
    if ($ok) { Write-Host "ok   $texto" } else { Write-Host "FALHA $texto" -ForegroundColor Red; $script:falhas++ }
}

function Roda([string[]]$argumentos) {
    # O texto de erro do filho pode vir pela saída de erro: aqui isso não é exceção, só texto para conferir.
    $ErrorActionPreference = 'Continue'
    $saida = & powershell -NoProfile -ExecutionPolicy Bypass -File $Script @argumentos 2>&1 | Out-String
    return @{ Codigo = $LASTEXITCODE; Texto = $saida }
}

$tmp = Join-Path ([IO.Path]::GetTempPath()) ('rgc-teste-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
$env:RGCONNECT_PASTA_CHAVE = Join-Path $tmp 'chave'
$env:RGCONNECT_SAIDA = Join-Path $tmp 'saida.txt'
$chave = Join-Path $env:RGCONNECT_PASTA_CHAVE 'chave-privada.xml'

try {
    # Assinar sem chave: erro claro.
    $r = Roda @('assinar')
    Confere ($r.Codigo -ne 0 -and $r.Texto -match 'gerar-chave') 'assinar sem chave falha e manda gerar a chave'

    # Gerar a chave.
    $r = Roda @('gerar')
    Confere ($r.Codigo -eq 0) "gerar termina sem erro ($($r.Texto.Trim()))"
    Confere (Test-Path $chave) 'a chave privada fica na pasta da chave'
    $publica = [IO.File]::ReadAllText($env:RGCONNECT_SAIDA)
    Confere ($publica -match '^<RSAKeyValue><Modulus>[A-Za-z0-9+/=]+</Modulus><Exponent>AQAB</Exponent></RSAKeyValue>$') 'a parte pública sai no formato XML que o app usa'
    Confere ($publica -notmatch '<D>|<P>|<Q>') 'a parte pública não leva nada da chave privada'
    $modulo = [Convert]::FromBase64String(([regex]::Match($publica, '<Modulus>(.*)</Modulus>')).Groups[1].Value)
    Confere ($modulo.Length -eq 384) "a chave tem 3072 bits ($($modulo.Length * 8))"
    Confere ([IO.File]::ReadAllText($chave) -match '<D>') 'o arquivo da chave tem a parte privada'

    # Só a conta atual tem acesso à pasta da chave, sem permissões herdadas.
    $acl = Get-Acl $env:RGCONNECT_PASTA_CHAVE
    $eu = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $regras = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
    Confere ($acl.AreAccessRulesProtected) 'a pasta da chave não herda permissões'
    Confere ($regras.Count -eq 1 -and $regras[0].IdentityReference -eq $eu) 'só a sua conta acessa a pasta da chave'

    # Gerar de novo não troca a chave.
    $antes = (Get-FileHash $chave).Hash
    $r = Roda @('gerar')
    Confere ($r.Codigo -eq 0 -and (Get-FileHash $chave).Hash -eq $antes) 'gerar de novo não troca a chave'
    Confere ([IO.File]::ReadAllText($env:RGCONNECT_SAIDA) -eq $publica) 'gerar de novo copia a mesma parte pública'

    # Arquivos de um "PR" falso: o exe compilado, uma versão e um UpdateKey.cs com a parte pública.
    $arq = Join-Path $tmp 'arquivos'
    New-Item -ItemType Directory -Path $arq | Out-Null
    Copy-Item $Exe (Join-Path $arq 'RGConnect.exe')
    [IO.File]::WriteAllText((Join-Path $arq 'RGConnect.version'), "9.9.9`n")
    [IO.File]::WriteAllText((Join-Path $arq 'UpdateKey.cs'), "public const string PublicKeyXml = `"$publica`";")
    $env:RGCONNECT_ARQUIVOS = $arq

    $r = Roda @('assinar', '-Pr', 'abc')
    Confere ($r.Codigo -ne 0) 'número de PR inválido é recusado'

    $r = Roda @('assinar', '-Pr', '12')
    Confere ($r.Codigo -eq 0) "assinar termina sem erro ($($r.Texto.Trim()))"
    $assinatura = [IO.File]::ReadAllText($env:RGCONNECT_SAIDA)
    $sha = (Get-FileHash -Algorithm SHA256 $Exe).Hash.ToLowerInvariant()

    # O próprio app confere a assinatura.
    [Reflection.Assembly]::LoadFrom($Exe) | Out-Null
    $info = New-Object RGConnectTray.UpdateInfo
    $info.Version = '9.9.9'; $info.Sha256 = $sha; $info.Signature = $assinatura
    Confere ([RGConnectTray.Updater]::VerifySignature($info, $publica)) 'o app aceita a assinatura gerada'
    Confere ([RGConnectTray.Updater]::CanInstallSilently($info, $true, $publica)) 'o app instalaria essa versão sem perguntar'
    $info.Version = '9.9.8'
    Confere (-not [RGConnectTray.Updater]::VerifySignature($info, $publica)) 'o app recusa a assinatura com outra versão'
    $info.Version = '9.9.9'; $info.Sha256 = ('0' * 64)
    Confere (-not [RGConnectTray.Updater]::VerifySignature($info, $publica)) 'o app recusa a assinatura com outro exe'

    # App do PR sem a sua parte pública: não assina.
    [IO.File]::WriteAllText((Join-Path $arq 'UpdateKey.cs'), 'public const string PublicKeyXml = "";')
    $r = Roda @('assinar', '-Pr', '12')
    Confere ($r.Codigo -ne 0 -and $r.Texto -match 'UpdateKey.cs') 'app sem a parte pública: recusa assinar'
    Remove-Item Env:RGCONNECT_ARQUIVOS

    # Os arquivos de duplo clique, pelo cmd, com o GitHub de verdade: a main ainda não tem chave, então o assinar
    # baixa o app e recusa. Se o GitHub limitar o acesso (403/429) ou a rede falhar, só avisa.
    $ErrorActionPreference = 'Continue'
    $saida = cmd /c "echo.| `"$Pasta\gerar-chave.cmd`"" 2>&1 | Out-String
    Confere ($saida -match 'chave') 'gerar-chave.cmd roda'
    $saida = cmd /c "echo 44| `"$Pasta\assinar-versao.cmd`"" 2>&1 | Out-String
    if ($saida -match 'UpdateKey.cs') {
        Confere $true 'assinar-versao.cmd baixa o app do PR 44 no GitHub e confere a chave embutida'
    } elseif ($saida -match '403|429|rate limit|conex|connect|resolv|remote name') {
        Write-Host "aviso: GitHub indisponível para o teste do assinar-versao.cmd: $($saida.Trim())" -ForegroundColor Yellow
    } else {
        Confere $false "assinar-versao.cmd com o GitHub ($($saida.Trim()))"
    }
} finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}

if ($falhas -gt 0) { Write-Host "$falhas teste(s) falharam." -ForegroundColor Red; exit 1 }
Write-Host 'Todos os testes da assinatura no Windows passaram.' -ForegroundColor Green

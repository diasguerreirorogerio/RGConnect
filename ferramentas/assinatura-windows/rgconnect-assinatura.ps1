# Assinatura das versões do app RGConnect, no Windows, sem Git Bash nem openssl.
#
#   gerar     cria a chave privada na sua pasta de usuário (uma vez) e copia a parte pública
#   assinar   baixa do GitHub o app de um PR (ou da main), assina e copia a assinatura
#
# Use pelos arquivos de duplo clique gerar-chave.cmd e assinar-versao.cmd, nesta mesma pasta.
# A chave privada nunca sai deste computador. A parte pública e a assinatura podem ser coladas no chat.
#
# Variáveis só para os testes: RGCONNECT_PASTA_CHAVE (pasta da chave), RGCONNECT_SAIDA (grava o resultado num arquivo),
# RGCONNECT_ARQUIVOS (pasta local com RGConnect.exe, RGConnect.version e UpdateKey.cs, no lugar do GitHub).
param(
    [Parameter(Mandatory = $true)][ValidateSet('gerar', 'assinar')][string]$Acao,
    [string]$Pr = ''
)

$ErrorActionPreference = 'Stop'
$Repo = 'diasguerreirorogerio/RGConnect'
$Pasta = if ($env:RGCONNECT_PASTA_CHAVE) { $env:RGCONNECT_PASTA_CHAVE } else { Join-Path $env:USERPROFILE '.rgconnect-assinatura' }
$Chave = Join-Path $Pasta 'chave-privada.xml'
$NoWindows = [Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT

function Falha([string]$texto) {
    Write-Host ''
    Write-Host "Erro: $texto" -ForegroundColor Red
    exit 1
}

function NovaRsa([int]$bits) {
    # No Windows, o mesmo tipo que o app usa para conferir (provedor RSA/AES, que assina com SHA-256), sem guardar a chave
    # no repositório de chaves do Windows: ela fica só no arquivo. Fora do Windows (só nos testes), o RSA padrão do .NET.
    if ($NoWindows) {
        $p = New-Object System.Security.Cryptography.CspParameters 24
        $rsa = New-Object System.Security.Cryptography.RSACryptoServiceProvider($bits, $p)
        $rsa.PersistKeyInCsp = $false
        return $rsa
    }
    $rsa = [System.Security.Cryptography.RSA]::Create()
    $rsa.KeySize = $bits
    return $rsa
}

function Entrega([string]$texto, [string]$oQue) {
    if ($env:RGCONNECT_SAIDA) { [IO.File]::WriteAllText($env:RGCONNECT_SAIDA, $texto) }
    $copiou = $false
    try { Set-Clipboard -Value $texto; $copiou = $true } catch { }
    Write-Host ''
    if ($copiou) {
        Write-Host "$oQue foi copiada. Cole no chat do Claude (Ctrl+V)." -ForegroundColor Green
    } else {
        Write-Host "Não consegui copiar. Selecione o texto abaixo e copie:" -ForegroundColor Yellow
        Write-Host $texto
    }
}

function SoVoce([string]$caminho) {
    # Tira a herança de permissões: só a sua conta do Windows lê a pasta da chave.
    if (-not $NoWindows) { return }
    $eu = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = New-Object System.Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $regra = New-Object System.Security.AccessControl.FileSystemAccessRule($eu, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $acl.AddAccessRule($regra)
    Set-Acl -Path $caminho -AclObject $acl
}

function LeChave {
    if (-not (Test-Path $Chave)) { Falha "não achei a chave em $Chave. Rode primeiro o gerar-chave.cmd." }
    $rsa = NovaRsa 3072
    $rsa.FromXmlString([IO.File]::ReadAllText($Chave))
    return $rsa
}

function Gerar {
    if (Test-Path $Chave) {
        Write-Host "A chave já existe em $Chave."
        Write-Host 'Não vou trocar: os apps instalados conferem as versões com ela. Copiando de novo só a parte pública.'
        $rsa = LeChave
    } else {
        if (-not (Test-Path $Pasta)) { New-Item -ItemType Directory -Path $Pasta | Out-Null }
        SoVoce $Pasta
        $rsa = NovaRsa 3072
        $privada = $rsa.ToXmlString($true)
        if ($rsa.KeySize -ne 3072) { Falha "a chave saiu com $($rsa.KeySize) bits em vez de 3072." }
        [IO.File]::WriteAllText($Chave, $privada)
        Write-Host "Chave privada criada em $Chave" -ForegroundColor Green
        Write-Host 'Guarde uma cópia dessa pasta num pendrive. Nunca mande a chave privada para ninguém, nem para o Claude.'
        Write-Host 'Se ela se perder, nada quebra: os apps só voltam a perguntar antes de atualizar.'
    }
    Entrega $rsa.ToXmlString($false) 'A parte pública da chave'
}

function Baixa([string]$base, [string]$caminho, [string]$destino) {
    Invoke-WebRequest -UseBasicParsing -Uri "$base/$caminho" -OutFile $destino -Headers @{ 'User-Agent' = 'RGConnect-assinatura' }
}

function Arquivos([string]$pr, [string]$dir) {
    if ($env:RGCONNECT_ARQUIVOS) {
        foreach ($n in 'RGConnect.exe', 'RGConnect.version', 'UpdateKey.cs') { Copy-Item (Join-Path $env:RGCONNECT_ARQUIVOS $n) $dir }
        return 'arquivos locais (teste)'
    }
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $api = "https://api.github.com/repos/$Repo"
    $cab = @{ 'User-Agent' = 'RGConnect-assinatura'; 'Accept' = 'application/vnd.github+json' }
    if ($pr) {
        $dados = Invoke-RestMethod -Uri "$api/pulls/$pr" -Headers $cab
        # Só PR do próprio repositório: um PR vindo de cópia (fork) de outra pessoa nunca é assinado.
        if ($dados.head.repo.full_name -ne $Repo) { Falha "o PR $pr não vem do repositório $Repo. Não assino." }
        $sha = $dados.head.sha
        $origem = "PR $pr ($($dados.title))"
    } else {
        $sha = (Invoke-RestMethod -Uri "$api/commits/main" -Headers $cab).sha
        $origem = 'main'
    }
    if ($sha -notmatch '^[0-9a-f]{40}$') { Falha 'o GitHub não devolveu o commit esperado.' }
    $base = "https://raw.githubusercontent.com/$Repo/$sha"
    Baixa $base 'panel/clients/windows/RGConnect.exe' (Join-Path $dir 'RGConnect.exe')
    Baixa $base 'panel/clients/windows/RGConnect.version' (Join-Path $dir 'RGConnect.version')
    Baixa $base 'windows-app/RGConnectTray/UpdateKey.cs' (Join-Path $dir 'UpdateKey.cs')
    return "$origem, commit $($sha.Substring(0, 7))"
}

function Assinar([string]$pr) {
    if ($pr -and $pr -notmatch '^[0-9]{1,6}$') { Falha "'$pr' não é um número de PR." }
    $rsa = LeChave
    $publica = $rsa.ToXmlString($false)
    $dir = Join-Path ([IO.Path]::GetTempPath()) ('rgconnect-assinar-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $dir | Out-Null
    try {
        $origem = Arquivos $pr $dir
        $versao = ([IO.File]::ReadAllText((Join-Path $dir 'RGConnect.version'))).Trim()
        if ($versao -notmatch '^[0-9]+(\.[0-9]+){1,3}$') { Falha "versão inesperada no RGConnect.version: '$versao'." }
        # O app desse PR precisa ter a SUA parte pública embutida; senão a assinatura não serviria para nada.
        $updateKey = [IO.File]::ReadAllText((Join-Path $dir 'UpdateKey.cs'))
        if (-not $updateKey.Contains($publica)) {
            Falha 'o app desse PR não tem a sua parte pública da chave (UpdateKey.cs). Mande a parte pública ao Claude primeiro.'
        }
        $sha = (Get-FileHash -Algorithm SHA256 -Path (Join-Path $dir 'RGConnect.exe')).Hash.ToLowerInvariant()
        $mensagem = "RGConnect|$versao|$sha"
        $dados = [Text.Encoding]::UTF8.GetBytes($mensagem)
        $assinatura = $rsa.SignData($dados, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)
        if (-not $rsa.VerifyData($dados, $assinatura, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)) {
            Falha 'a assinatura não conferiu logo depois de feita.'
        }
        Write-Host "Assinei o app $versao de: $origem"
        Write-Host "sha256 do exe: $sha"
        Entrega ([Convert]::ToBase64String($assinatura)) 'A assinatura'
    } finally {
        Remove-Item -Recurse -Force $dir -ErrorAction SilentlyContinue
    }
}

try {
    if ($Acao -eq 'gerar') { Gerar } else { Assinar $Pr }
} catch {
    Falha $_.Exception.Message
}

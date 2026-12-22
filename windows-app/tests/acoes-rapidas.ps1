# Teste das ações rápidas num Windows de verdade (o CI roda como administrador):
# prepara com o próprio app (--preparar-acoes), confere as permissões da pasta e a tarefa, e faz a tarefa (SYSTEM) atender pedidos.
param([Parameter(Mandatory = $true)][string]$Exe)
$ErrorActionPreference = 'Stop'
$falhas = 0
function Confere([bool]$ok, [string]$texto) {
  if ($ok) { Write-Host "ok   $texto" } else { Write-Host "FAIL $texto"; $script:falhas++ }
}

$p = Start-Process -FilePath (Resolve-Path $Exe) -ArgumentList '--preparar-acoes', '"W32Time,Servico Que Nao Existe,x & calc"' -Wait -PassThru
Confere ($p.ExitCode -eq 0) "preparo pelo app (código $($p.ExitCode))"

$base = Join-Path $env:ProgramData 'RGConnect'
$dir = Join-Path $base 'acoes'
$pedidos = Join-Path $dir 'pedidos'
$resultados = Join-Path $dir 'resultados'
Confere (Test-Path (Join-Path $dir 'acoes.ps1')) 'script gravado'
$lista = @(Get-Content (Join-Path $dir 'permitidos.txt') | Where-Object { $_ })
Confere ($lista.Count -eq 2 -and $lista[0] -eq 'W32Time' -and $lista[1] -eq 'Servico Que Nao Existe') "lista só com nomes válidos ($($lista -join ' | '))"

# permissões: o grupo Usuários só lê a pasta e os resultados; grava só nos pedidos
$escrita = [Security.AccessControl.FileSystemRights]'WriteData, AppendData, Delete, ChangePermissions, TakeOwnership'
function UsuariosGravam([string]$caminho) {
  $regras = (Get-Acl $caminho).Access | Where-Object {
    $_.AccessControlType -eq 'Allow' -and
    ($_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -in @('S-1-5-32-545', 'S-1-5-11', 'S-1-1-0', 'S-1-3-0'))
  }
  return @($regras | Where-Object { ($_.FileSystemRights -band $escrita) -ne 0 }).Count -gt 0
}
Confere (-not (UsuariosGravam $base)) 'usuários não gravam na pasta do RGConnect'
Confere (-not (UsuariosGravam $dir)) 'usuários não gravam na pasta das ações'
Confere (-not (UsuariosGravam (Join-Path $dir 'acoes.ps1'))) 'usuários não mudam o script'
Confere (-not (UsuariosGravam $resultados)) 'usuários não gravam nos resultados'
Confere (UsuariosGravam $pedidos) 'usuários deixam pedidos'
Confere ((Get-Acl $dir).Owner -match 'Administra') "dono é o grupo Administradores ($((Get-Acl $dir).Owner))"

$t = Get-ScheduledTask -TaskPath '\RGConnect\' -TaskName 'Acoes Rapidas'
Confere ($t.Principal.UserId -eq 'SYSTEM') "tarefa roda como SYSTEM ($($t.Principal.UserId))"
Confere ($t.Actions[0].Execute -eq 'cmd.exe' -and $t.Actions[0].Arguments -like '/c if exist*pedido-*.txt*acoes.ps1*') 'tarefa só abre o PowerShell quando há pedido'
Confere ($t.Triggers[0].Repetition.Interval -eq 'PT1M') 'a cada minuto'

function Pede([string]$id, [string]$texto) {
  Set-Content -LiteralPath (Join-Path $pedidos "pedido-$id.txt") -Value $texto -Encoding ASCII
}
Pede '101' "acao=fila"
Pede '102' "acao=servico`r`nservico=w32time"
Pede '103' "acao=servico`r`nservico=Spooler"
Pede '104' "acao=formatar"
Set-Content -LiteralPath (Join-Path $pedidos 'pedido-abc.txt') -Value 'acao=fila'
Start-ScheduledTask -TaskPath '\RGConnect\' -TaskName 'Acoes Rapidas'
$fim = (Get-Date).AddSeconds(90)
while ((Get-Date) -lt $fim -and -not (Test-Path (Join-Path $resultados 'resultado-104.txt'))) { Start-Sleep -Seconds 2 }
function Resultado([string]$id) {
  $f = Join-Path $resultados "resultado-$id.txt"
  if (Test-Path $f) { return (Get-Content -LiteralPath $f -Raw -Encoding UTF8).Trim() } else { return '(sem resultado)' }
}
$r = Resultado '101'; Confere ($r -like 'ok fila de impress*Running') "fila de impressão limpa pela tarefa: $r"
$r = Resultado '102'; Confere ($r -like 'ok servi*W32Time reiniciado, Running') "serviço da lista reiniciado: $r"
$r = Resultado '103'; Confere ($r -like 'sem_preparo*') "serviço fora da lista não é tocado: $r"
$r = Resultado '104'; Confere ($r -like 'erro*') "ação desconhecida: $r"
Confere (-not (Test-Path (Join-Path $pedidos 'pedido-abc.txt'))) 'pedido com nome inválido é apagado'
Confere (-not (Test-Path (Join-Path $resultados 'resultado-abc.txt'))) '... sem resultado'
Confere (@(Get-ChildItem $pedidos -Filter 'pedido-*.txt').Count -eq 0) 'pedidos atendidos saem da pasta'

# preparar de novo (serviço novo cadastrado) troca a lista e mantém a tarefa
$p = Start-Process -FilePath (Resolve-Path $Exe) -ArgumentList '--preparar-acoes', '"Spooler2,W32Time"' -Wait -PassThru
Confere ($p.ExitCode -eq 0) 'preparo de novo'
Confere ((@(Get-Content (Join-Path $dir 'permitidos.txt') | Where-Object { $_ }) -join ',') -eq 'Spooler2,W32Time') 'lista trocada'

schtasks /delete /tn 'RGConnect\Acoes Rapidas' /f | Out-Null
if ($falhas -gt 0) { Write-Host "$falhas falha(s)"; exit 1 }
Write-Host 'Todos os testes das ações rápidas no Windows passaram.'

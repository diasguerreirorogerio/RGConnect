# RGConnect para Windows (app de bandeja)

Aplicativo no estilo do Hamachi que fica perto do relógio do Windows.

- Ícone na bandeja com o estado: verde (conectado), cinza (desligado), amarelo (conectando), vermelho (serviço com problema).
- Janela com o nome e o IP desta máquina (clique no IP para copiar), a rede atual e um botão **Ligar/Desligar**.
- Lista das máquinas da rede separadas em **Online** e **Offline**, com IP, último contato, **latência** (medida com `tailscale ping`
  a cada 30 s com a janela aberta e a cada 3 min com ela fechada; a dica avisa quando a conexão passa pelo servidor retransmissor) e sistema.
- Menu da bandeja **Máquinas**: cada máquina com online/offline e latência, com atalhos de Área de Trabalho Remota e copiar IP.
  A dica do ícone mostra quantas estão online.
- **Reconexão automática** (Configurações, ligada por padrão): se a VPN ficar desligada sem a pessoa ter clicado em Desligar no app,
  o app tenta religar sozinho (sem pedir administrador), com espera crescente de 30 s a 5 min. Se o Windows não deixar, avisa uma vez
  com um clique para religar. Se o serviço do Tailscale estiver parado, avisa com um clique que religa o serviço e o deixa iniciando
  com o Windows e reiniciando sozinho se cair (pede a confirmação do Windows). Depois de queda de internet o próprio Tailscale volta sozinho.
- **Registro de sessões**: o app anota as conexões com outras máquinas (quando o Tailscale marca tráfego com ela; pausas de menos de
  2 minutos contam como a mesma sessão, e sessões de menos de 30 s são ignoradas) e envia ao painel a cada 15 minutos e ao fechar.
- Botão direito em uma máquina: copiar IP ou nome, **Área de Trabalho Remota**, abrir pastas compartilhadas,
  abrir no navegador e ping. Duplo clique copia o IP.
- Máquinas que dão acesso à rede local de uma loja (sub-redes) aparecem com **+ LAN**. O botão direito mostra as faixas,
  o endereço de exemplo (inclusive no formato `192-168-0-10-via-7`) e atalhos de RDP e ping para dentro da sub-rede.
- Aviso na bandeja quando uma máquina fica online ou offline (pode ser desligado em Configurações).
- **Rede > Entrar em uma rede**: nome e senha da rede, ou código de convite.
- **Rede > Compartilhar a rede local desta máquina**: detecta a rede local e oferece como sub-rede
  (o administrador aprova no painel). Também tem **Parar de compartilhar**.
- Se a rede exigir aprovação, o app mostra "Aguardando a aprovação do administrador" e conecta sozinho quando for aprovado.
- **Rede > Sair da rede**.
- **Atualização automática**: o app consulta o painel 1 minuto depois de abrir e a cada 6 horas. Quando há versão nova,
  mostra um aviso na bandeja; um clique baixa, confere o hash e reabre na versão nova, sem derrubar a conexão.
  Também dá para procurar em **Ferramentas > Procurar atualização**.
  Se a versão vier **assinada** com a chave embutida no app (`UpdateKey.cs`, gerada por `scripts/assinar-app.sh`) e a opção
  "Instalar versões novas sem perguntar" estiver ligada, instala sozinho e avisa depois. Sem chave ou sem assinatura, pergunta como antes.
- **Ferramentas > Verificar esta máquina**: confere o Tailscale (instalado e rodando), a rede, **qual servidor de controle a máquina usa**
  (avisa quem ficou no endereço antigo depois da troca de domínio), se o painel responde (explica o erro 401 de quem pôs o endereço do servidor
  de controle em Configurações), se há caminho direto até as outras máquinas, o DNS dos nomes e a **Área de Trabalho Remota** (ligada, porta 3389
  e firewall). Cada item diz como corrigir; **Copiar relatório** gera um texto para o suporte (sem chaves nem senhas). Só lê, nunca altera a máquina.
  Roda sozinha 30 s depois de abrir, a cada hora e depois de entrar na rede ou mudar as configurações: se achar algo, aparece
  "⚠ N problemas: clique para ver" na barra de baixo e um aviso na bandeja (uma vez por conjunto de problemas).
  O resultado resumido (códigos como `servidor_antigo` ou `dns`) vai para o painel, que mostra selos na lista de máquinas.
- **Rede > Mover para o servidor novo** (também na janela "Verificar esta máquina" e no menu da bandeja, só quando a máquina usa o servidor antigo):
  depois de uma troca de domínio, o app lê do painel atual qual é o servidor de controle e o painel novos, confere que o painel novo responde e anuncia o mesmo
  servidor, e entra de novo **na mesma rede**, pedindo só a senha da rede. O endereço do painel em Configurações é atualizado sozinho **depois** que a entrada dá certo;
  cancelar ou errar a senha deixa tudo como estava. Só aceita endereços `https` simples (sem usuário, caminho ou consulta).
- Na primeira vez, instala o cliente Tailscale sozinho (pede confirmação do Windows).
- Instala a si mesmo em `%LOCALAPPDATA%\Programs\RGConnect`, cria atalho no menu Iniciar e inicia com o Windows.
  Não precisa de administrador para isso. As ações de rede (ligar, desligar, entrar, sair) pedem a confirmação do Windows.

## Como o usuário recebe o app

O painel serve o executável em `https://vpn.179.66.139.189.sslip.io/download/RGConnect.exe`.
No download, o painel acrescenta ao final do arquivo o endereço do servidor, então o app já vem configurado.
Com `?convite=CODIGO` no link, o app também já abre a tela de entrada com o convite preenchido.

O exe não é assinado digitalmente. Na primeira vez o Windows SmartScreen pode avisar: clique em
**Mais informações** e depois em **Executar assim mesmo**.

## Compilar

O app usa .NET Framework 4.8, que já vem no Windows 10 e 11, então o exe tem menos de 100 KB e não precisa de instalador.

No Linux (é assim que o `panel/clients/windows/RGConnect.exe` do repositório é gerado):

```bash
sudo apt install mono-devel
./build-linux.sh        # compila e copia para panel/clients/windows/RGConnect.exe
./tests/run.sh          # testes do núcleo (leitura do status e da configuração embutida)
```

No Windows, com o SDK do .NET 8:

```powershell
dotnet build RGConnectTray\RGConnectTray.csproj -c Release
```

O GitHub Actions (`.github/workflows/windows-app.yml`) faz duas coisas em todo PR e em cada push na `main`:
compila com o compilador da Microsoft e, no job `exe-confere`, recompila com o Mono (o mesmo `build-linux.sh`) e **falha se o
`RGConnect.exe` ou o `RGConnect.version` versionados não forem idênticos ao que o código gera**. Ou seja: se você mudar o código
sem recompilar e fazer commit do exe, o PR fica vermelho.

Para publicar uma versão nova:

1. aumente `Version` em `RGConnectTray/AppInfo.cs` (ex.: 1.2.0 para 1.3.0);
2. rode `./build-linux.sh` (gera o exe e o `RGConnect.version` em `panel/clients/windows/`);
3. faça commit e atualize o VPS com `sudo ./scripts/atualizar.sh`.

Os apps instalados percebem a versão nova sozinhos em até 6 horas.

## Arquivos

| Arquivo | Conteúdo |
|---|---|
| `Program.cs` | Início, instância única, instalação na primeira execução |
| `TrayContext.cs` | Ícone da bandeja, atualização a cada 5 s, ações e avisos |
| `MainForm.cs` | Janela principal e lista de máquinas |
| `Forms.cs` | Telas de entrar na rede, configurações e espera |
| `TailscaleClient.cs` | Leitura de `tailscale status --json` e comandos (com elevação do UAC) |
| `PanelApi.cs` | Chamadas à API do painel (`/api/join`, `/api/public/info`) |
| `AppConfig.cs` | Configuração embutida no exe e salva em `%APPDATA%\RGConnect` |
| `SelfInstall.cs` | Cópia para `%LOCALAPPDATA%\Programs\RGConnect` e atalho no menu Iniciar |
| `Icons.cs` | Ícones desenhados em tempo de execução |
| `Routes.cs` | Leitura das sub-redes, inclusive o formato 4via6 |
| `Migration.cs` | "Mover para o servidor novo": decide se há o que mover e valida os endereços (sem tocar na máquina) |
| `Diagnostics.cs` | "Verificar esta máquina": leituras (registro, portas, firewall, Tailscale, painel), avaliação e relatório |
| `DiagnosticsForm.cs` | Janela da verificação |
| `Updater.cs` | Atualização automática (consulta, download, conferência do hash e troca do exe) |
| `AppInfo.cs` | Número da versão |
| `LocalLan.cs` | Detecção das redes locais e montagem das rotas para compartilhar |

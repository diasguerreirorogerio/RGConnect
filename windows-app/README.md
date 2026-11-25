# RGConnect para Windows (app de bandeja)

Aplicativo no estilo do Hamachi que fica perto do relógio do Windows.

- Ícone na bandeja com o estado: verde (conectado), cinza (desligado), amarelo (conectando), vermelho (serviço com problema).
- Janela com o nome e o IP desta máquina (clique no IP para copiar), a rede atual e um botão **Ligar/Desligar**.
- Lista das máquinas da rede separadas em **Online** e **Offline**, com IP, último contato e sistema.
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

O GitHub Actions (`.github/workflows/windows-app.yml`) compila com o compilador da Microsoft a cada alteração
nesta pasta e guarda o exe como artefato.

Depois de alterar o app, rode `./build-linux.sh`, faça commit do novo `panel/clients/windows/RGConnect.exe`
e atualize o VPS com `sudo ./scripts/atualizar.sh`.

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
| `LocalLan.cs` | Detecção das redes locais e montagem das rotas para compartilhar |

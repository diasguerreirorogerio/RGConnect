# Roteiro de teste num Windows real

Quase tudo o que o app faz no Windows foi testado no Linux, com o Mono e com o painel simulado. O que nunca rodou é a parte que só o
Windows tem: o registro, o firewall, o aviso de administrador (UAC), o log de eventos, a tela de verdade, as impressoras. Este roteiro
diz o que fazer e o que deve acontecer, item por item. Os itens estão na ordem do que mais importa.

**Não precisa fazer tudo de uma vez.** A rodada 1 leva uns 30 minutos e já cobre o que todo PC de loja usa. As outras podem ficar para
outro dia.

## Antes de começar

- **Dois computadores:**
  - o **PC de suporte**, com o RGConnect, na rede de suporte (o seu PC);
  - o **PC de teste**, com Windows 10 ou 11 e o RGConnect 1.24 ou mais novo (veja em **Ajuda > Sobre**).
  Pode ser uma máquina de loja num dia calmo, mas um PC que não seja o caixa é melhor: alguns itens reiniciam a máquina e instalam programas.
- **Uma rede de teste** no painel (por exemplo `teste`) com o PC de teste dentro. Assim os avisos e as ações não caem numa loja de verdade.
  Em **Configurar**, marque **Avisar quando ficar offline**, senão os itens de aviso não mandam nada.
- O **painel** aberto no navegador do PC de suporte, entrando como administrador.

## Como me mandar o resultado

Para cada item, mande o número, ✅ ou ❌ e, quando falhar, um print da tela e a mensagem de erro, se tiver. Exemplo:

> 1.4 ✅ · 2.3 ❌ o print veio todo preto (print anexo) · 3.2 pulei, sem PDV nesse PC

Com isso eu corrijo o que falhar e atualizo a lista de limites conhecidos do projeto. Não mande senhas, chaves nem o conteúdo do `.env`
nos prints.

---

## Rodada 1: o básico (cerca de 30 minutos)

- [ ] **1.1 Instalar.** No PC de teste, abra `https://vpn.rgconnect.tech/entrar`, baixe e abra o RGConnect.
  - **Deve:** o Windows pode avisar que o programa não é reconhecido (o exe não tem assinatura digital); em **Mais informações >
    Executar assim mesmo** o app abre. Ele instala o Tailscale se faltar e fica perto do relógio.
  - **Se falhar:** o texto do aviso e em que passo parou.
- [ ] **1.2 Entrar na rede.** **Rede > Entrar em uma rede...** com o nome e a senha da rede de teste.
  - **Deve:** em até 1 minuto a máquina aparece online no painel (**Membros** da rede) e na lista do app no PC de suporte.
- [ ] **1.3 Reiniciar o PC de teste.**
  - **Deve:** depois de ligar e entrar no Windows, o app abre sozinho e a máquina volta online sem ninguém mexer.
- [ ] **1.4 Área de Trabalho Remota pelo app.** No PC de suporte, clique com o botão direito no PC de teste: **Área de Trabalho
  Remota**.
  - **Deve:** abre a conexão do Windows pedindo o usuário e a senha do PC de teste.
  - **Se falhar:** no PC de teste, a Área de Trabalho Remota está ligada? (Windows Home não recebe conexão.)
- [ ] **1.5 RDP pelo painel.** No painel, **RDP** na máquina, escreva um motivo e abra o arquivo baixado.
  - **Deve:** abre a mesma conexão do 1.4, e o motivo aparece em **Relatórios > Registro de atividades**.
- [ ] **1.6 Latência e ping.** Na lista do app no PC de suporte, veja a coluna ao lado do IP do PC de teste.
  - **Deve:** mostra o tempo em ms. Passando o mouse, diz se a conexão está passando pelo retransmissor (mais lenta). Botão direito >
    **Ping** abre o `ping` do Windows e ele responde.
- [ ] **1.7 Verificar esta máquina.** No PC de teste, **Ferramentas > Verificar esta máquina...**.
  - **Deve:** cada linha bate com a realidade. Confira principalmente:
    - "Área de Trabalho Remota": liga e desliga em **Configurações do Windows > Sistema > Área de Trabalho Remota**; rode de novo e veja a linha mudar;
    - o firewall;
    - a porta 3389.
  - **Se falhar:** print da janela e o que está diferente.
- [ ] **1.8 Versão e saúde no painel.** Na lista de **Membros**, veja a linha do PC de teste.
  - **Deve:** mostra `app 1.24.0` (ou a versão instalada). Se o Windows estiver esperando reiniciar, sem atualizações há 45 dias ou
    sem antivírus, aparece o selo correspondente. Confira com **Configurações do Windows > Windows Update** e **Segurança do Windows**.
- [ ] **1.9 CPU, memória e tempo ligado.** Espere 5 minutos depois de conectar.
  - **Deve:** a linha da máquina mostra `CPU ...% · memória ...% · ligada há ...`, perto do que o **Gerenciador de Tarefas** mostra.
- [ ] **1.10 Inventário.** Espere 2 minutos depois de conectar e abra **Mais > Inventário**.
  - **Deve:** sistema e build, modelo, processador, memória, discos com espaço livre, placas de rede e a lista de programas batem com
    **Configurações > Sistema > Sobre** e **Aplicativos instalados**.
- [ ] **1.11 Certificado digital A1** (só se o PC tiver um instalado no Windows).
  - **Deve:** o **Inventário** mostra o titular, o CNPJ/CPF e o vencimento. Um certificado guardado só como arquivo `.pfx` numa pasta
    não aparece, de propósito.
- [ ] **1.12 Atualização do app.** Em **Ferramentas > Procurar atualização**.
  - **Deve:** diz "Você já está na versão mais recente". Quando sair uma versão nova, ela é oferecida, instala e o app reabre na versão nova.
- [ ] **1.13 Windows 7** (só se você tiver um PC com Windows 7 ou 8 à mão). Abra o RGConnect nele.
  - **Deve:** aparece o aviso "Windows sem suporte" explicando o motivo, e o app fecha sem instalar nada.

## Rodada 2: conversa entre a loja e o suporte (cerca de 20 minutos)

- [ ] **2.1 Pedir ajuda.** No PC de teste, bandeja > **Pedir ajuda ao suporte...**, escreva "teste" e envie.
  - **Deve:** chega no Telegram (e no WhatsApp ou e-mail, se ligados) e em **Pedidos de ajuda**, no topo do painel.
- [ ] **2.2 Mensagem na tela.** No painel, **Mais > Mensagem** na máquina: "teste do suporte".
  - **Deve:** em até 1 minuto aparece uma janela **por cima das outras** no PC de teste, mesmo com outro programa em tela cheia.
- [ ] **2.3 Conversa.** No PC de teste, bandeja > **Conversar com o suporte...** e mande "oi". Feche a janela. No painel, botão
  **Conversa** da máquina: responda.
  - **Deve:** com a janela fechada, a resposta abre a janela sozinha em até 1 minuto, com um aviso na bandeja.
- [ ] **2.4 Print da tela.** No painel, **Print** na máquina. No PC de teste, clique em **Enviar**.
  - **Deve:** a imagem aparece no painel, nítida e com as cores certas.
  - Teste também com **dois monitores**, se houver: as duas telas aparecem.
  - Teste também com a **escala de tela** do Windows em 125% ou 150%: nada pode ficar cortado.
  - Peça outro print e clique em **Não enviar**: o painel mostra que a loja negou.
- [ ] **2.5 Print com a tela bloqueada.** Bloqueie o PC de teste (Windows + L) e peça um print.
  - **Deve:** nada sai sem alguém clicar em **Enviar**. Conte o que aconteceu: o pedido esperou, venceu em 1 minuto ou deu erro.
- [ ] **2.6 Autorização da loja.** Em **Configurar** da rede de teste, ligue **Pedir a autorização da loja antes de cada acesso
  remoto**. No painel, **RDP** na máquina.
  - **Deve:** a pergunta aparece por cima das outras janelas no PC de teste. **Permitir** libera o download do `.rdp`; **Negar**
    não libera.
  - Desligue a opção no fim.

## Rodada 3: ações na máquina (use a rede de teste; cerca de 30 minutos)

- [ ] **3.1 Reiniciar pelo painel.** No painel, **Mais > Reiniciar** e escolha **agora**.
  - **Deve:** no PC de teste aparece o aviso com a contagem de 5 minutos, por cima das outras janelas. **Adiar 15 minutos** funciona uma
    vez. **Reiniciar agora** reinicia o Windows, e a máquina volta online sozinha.
  - Repita com a tela bloqueada e conte o que aconteceu.
- [ ] **3.2 Ações rápidas.** No painel, **Mais > Ações > Limpar a fila de impressão**.
  - **Deve:** na primeira vez, o PC de teste pergunta "Preparar agora?". Com **Preparar**, aparece o aviso de administrador (UAC). Depois
    de aceitar, o painel mostra "feito" em até 2 minutos.
  - Para reiniciar um serviço, cadastre antes um em **Configurar** da rede (ex.: `Spooler`), peça de novo e confira em `services.msc`.
- [ ] **3.3 Script aprovado sem administrador.** No topo, **Lojas > Scripts**: cadastre um script com
  `Get-Date; $env:COMPUTERNAME` e rode na máquina (**Mais > Script**).
  - **Deve:** em até 2 minutos o painel mostra a data e o nome do PC na saída, com o código 0.
- [ ] **3.4 Script com administrador.** Mesmo script marcado **Precisa de administrador**.
  - **Deve:** o PC de teste mostra o UAC. Aceito, a saída aparece no painel. Negado, o painel mostra que falhou.
- [ ] **3.5 Instalar programa.** Em **Lojas > Instalar programas**, cadastre um instalador pequeno e conhecido (por exemplo o `.msi`
  do 7-Zip) e mande instalar no PC de teste.
  - **Deve:**
    - o PC pergunta "Permitir?" e depois mostra o UAC;
    - o programa aparece em **Aplicativos instalados**;
    - o painel mostra **instalado** em **Instalações**.
  - Teste também um `.exe` com o parâmetro silencioso do fabricante (no 7-Zip, `/S`).
- [ ] **3.6 Enviar arquivo.** No PC de teste, **Ferramentas > Configurações...**: marque **Receber arquivos do suporte pela VPN**
  (pede administrador uma vez). No PC de suporte, botão direito no PC de teste: **Enviar arquivo...**.
  - **Deve:** o arquivo chega em **Documentos\Arquivos RGConnect**, com um aviso na bandeja. Um `.exe` recebido faz o Windows avisar
    antes de abrir ("veio de outro computador").
- [ ] **3.7 Ligar pela rede (Wake-on-LAN)** (só com dois PCs no cabo, na mesma rede local, e o Wake-on-LAN ligado na BIOS). Desligue um
  e, no painel, clique em **Ligar** nele.
  - **Deve:** liga em até 3 minutos.

## Rodada 4: o que o app lê do Windows (cerca de 20 minutos, mais esperas)

- [ ] **4.1 Erros do Windows.** Abra **Mais > Erros** da máquina.
  - **Deve:** os desligamentos inesperados, as telas azuis, os erros de disco e os programas que travaram nos últimos 30 dias batem com
    o **Visualizador de Eventos**. Em **Logs do Windows > Aplicativo** e **Sistema**, filtre pelos eventos 1000, 1002, 1026, 41, 6008 e
    1001.
  - Se o PC tiver PDV, cadastre o nome do programa em **Programas do PDV desta rede**.
- [ ] **4.2 Periféricos.** Abra **Mais > Periféricos**.
  - **Deve:** as impressoras, as portas COM e os aparelhos USB batem com **Impressoras e scanners** e com o **Gerenciador de
    Dispositivos**.
  - Marque **Vigiar** numa impressora USB e desligue o cabo dela. Conte se ela aparece como **offline** e se o aviso sai em uns 5
    minutos. Isso muda de driver para driver, então diga a marca e o modelo.
- [ ] **4.3 Qualidade da conexão.** Espere 15 minutos e clique em **Conexão**, acima da lista de membros.
  - **Deve:** a máquina tem pontos no gráfico, com a latência em ms.
- [ ] **4.4 Velocidade da internet.** Em **Conexão**, clique em **Testar velocidade agora**.
  - **Deve:** em até 2 minutos aparece o download e o upload, perto do que o [speedtest](https://www.speedtest.net) mostra no mesmo PC.
- [ ] **4.5 Troca de internet** (se der para trocar, por exemplo ligando o PC de teste no roteador do celular por uns 5 minutos).
  - **Deve:** sai o aviso de troca de internet, e outro ao voltar.
- [ ] **4.6 Vigiar aparelho da rede local.** No topo da rede de teste, **Vigiar aparelho**: cadastre uma impressora de rede ou o
  roteador (ex.: `192.168.0.1`, porta `80`).
  - **Deve:** em até 3 minutos fica **respondendo**. Cadastre um endereço que não existe na rede e veja ficar **sem resposta** depois de
    uns 3 minutos.

## Rodada 5: rede e servidor (opcional, conforme o que você usa)

- [ ] **5.1 Mover para o servidor novo** (numa máquina que ainda mostra **usa o servidor antigo**). **Rede > Mover para o servidor
  novo...** com a senha da rede.
  - **Deve:** a máquina continua na mesma rede, com o mesmo nome, e o selo some do painel.
- [ ] **5.2 Compartilhar a rede local.** No PC de teste, **Rede > Compartilhar a rede local desta máquina...** com a faixa da loja
  (ex.: `192.168.0.0/24`). Aprove no painel, se pedir.
  - **Deve:** do PC de suporte, um aparelho da loja que não tem o app (impressora, outro PC) responde pelo endereço que o app mostra.
- [ ] **5.3 Navegar pela internet da loja.** No painel, **Mais > Navegar pela internet** na máquina. No PC de suporte, bandeja >
  **Navegar pela internet de uma loja**.
  - **Deve:** um site como `https://meuip.com.br` mostra o endereço da loja. **Voltar a usar a internet deste computador** volta
    para o endereço normal.
- [ ] **5.4 Horário de acesso.** Em **Configurar** da rede de teste, ponha um horário que já passou hoje.
  - **Deve:** em cerca de 1 minuto o PC de suporte deixa de alcançar o PC de teste (o ping para de responder). Desligue no fim.
- [ ] **5.5 Backup do banco** (só se a máquina tem PostgreSQL e o backup do servidor já está configurado). Siga a seção "Backup do
  banco da loja" do README.
  - **Deve:** o app pede a senha do banco uma vez. Depois do primeiro horário, **Lojas > Backups do banco** mostra o último backup com
    o tamanho.

---

## Depois do teste

Os itens que passarem saem dos **limites conhecidos** do `CLAUDE.md` e passam a constar como conferidos num Windows real, com a data. Os
que falharem viram correção.

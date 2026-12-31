# RGConnect

Rede privada virtual no estilo do Hamachi, hospedada no seu próprio VPS.

Computadores em lugares diferentes (lojas, clientes, sua casa) entram em uma **rede** com nome e senha
e passam a se enxergar como se estivessem na mesma rede local. Cada máquina recebe um IP fixo
(faixa `100.64.x.x`) e um nome, por exemplo `caixa01.rgconnect.internal`.

Pensado para **suporte e acesso remoto**: acessar PCs de clientes por RDP, VNC ou AnyDesk direto,
conectar no PostgreSQL de uma loja, abrir pastas compartilhadas etc.

> **Operando o servidor?** O [guia de operação](docs/OPERACAO.md) tem a rotina, o que fazer quando algo para e como restaurar tudo num VPS novo.
>
> **Testando o app num PC de verdade?** O [roteiro de teste no Windows](docs/TESTE-WINDOWS.md) diz, item por item, o que fazer e o que deve acontecer.

## Como funciona

| Peça | O que faz |
|---|---|
| [Headscale](https://github.com/juanfont/headscale) 0.29 | Servidor de controle, compatível com os clientes oficiais do Tailscale. Distribui chaves e IPs. |
| Clientes Tailscale | Instalados em cada máquina. Usam WireGuard e, sempre que possível, conectam **direto** uma na outra (mesh), sem passar pelo VPS. |
| DERP embutido | Quando duas máquinas não conseguem conexão direta (NAT muito fechado), o tráfego passa criptografado pelo VPS. |
| Painel RGConnect | Interface em português para criar redes, ver quem está online, gerar convites e remover máquinas. |
| Caddy | HTTPS automático (Let's Encrypt) para o painel e para o Headscale. |

Endereços (o [sslip.io](https://sslip.io) faz o nome apontar para o IP, sem precisar de domínio):

- Painel: `https://vpn.179.66.139.189.sslip.io`
- Servidor de controle: `https://hs.179.66.139.189.sslip.io`

### Redes e isolamento

- Cada rede do painel vira um usuário no Headscale.
- Máquinas de uma rede **só enxergam máquinas da mesma rede**. O painel gera e aplica essa política sozinho.
- Uma rede marcada como **rede de suporte** (seus técnicos) consegue acessar máquinas de **todas** as redes.
  As redes de clientes não conseguem iniciar conexão para a rede de suporte.
- **Ligações entre redes**: para liberar só algumas redes (em vez de todas), crie uma ligação na tela da rede
  ("Ligações com outras redes"). Ela vale num sentido ou nos dois. Sem ligação, as redes ficam isoladas.
  Numa ligação de um sentido dá para escolher **só algumas máquinas** da rede de origem (ex.: o seu PC, e não a VPS):
  só elas iniciam conexões e só elas aparecem na outra rede.
  Atenção: as máquinas ligadas passam a **aparecer** umas para as outras (nome e IP), mesmo quando a conexão
  só pode ser iniciada num sentido. Isso vale também para a rede de suporte. Cada ligação criada ou removida entra
  no registro de atividades e gera aviso no Telegram. O botão **Mapa de acesso** mostra, em frases e numa tabela, quem inicia conexões para quem.
- **Regras por porta**: em **Configurar** a rede, o campo "Portas liberadas nesta rede" deixa chegar às máquinas dela só
  o necessário (ex.: `3389, 5432` para Área de Trabalho Remota e PostgreSQL). Aceita números, faixas (`8000-8010`) e `tcp:` ou
  `udp:` na frente (`udp:53`); sem prefixo vale para TCP e UDP. Vazio = todas as portas (o padrão, igual a antes).
  A regra vale para quem chega da própria rede e das ligações, e também para as sub-redes da loja. A **rede de suporte continua
  alcançando todas as portas**, e o ping continua liberado. A mudança vai para o Headscale na hora e aparece como selo na tela da rede.
- O tráfego de internet das máquinas **não** passa pelo VPN, só o tráfego entre as máquinas da rede.
- O VPS em si não faz parte das redes, então os serviços dele (PostgreSQL, MCP) não ficam expostos pela VPN.

## Instalação no VPS

Requisitos: Linux 64 bits (Ubuntu 22.04+ ou Debian 12+ recomendados), 1 GB de RAM, portas 80 e 443 livres.

```bash
ssh usuario@179.66.139.189
sudo git clone https://github.com/diasguerreirorogerio/RGConnect.git /opt/rgconnect
cd /opt/rgconnect
sudo ./install.sh
```

O instalador:

1. mostra sistema, memória, disco e avisa se as portas 80/443 já estão em uso;
2. instala o Docker, se faltar (pede confirmação);
3. cria o `.env` com a senha do painel e segredos aleatórios (`chmod 600`);
4. pergunta antes de aplicar as regras do `ufw`;
5. sobe o Headscale, cria a chave de API do painel e sobe o painel e o Caddy.

**Portas que precisam estar liberadas** (no `ufw` e também no painel de firewall do provedor do VPS):

| Porta | Uso |
|---|---|
| 22/tcp | SSH |
| 80/tcp | Validação do Let's Encrypt e redirecionamento |
| 443/tcp e 443/udp | Painel, Headscale e DERP |
| 3478/udp | STUN (ajuda as máquinas a se conectarem direto) |

### Celular (Android e iPhone) e painel instalável

**Entrar pelo celular:** o celular usa o **app oficial do Tailscale**, apontado para o servidor do RGConnect. A página `/celular` (também em **Entrar em uma rede**) mostra o passo a passo e o endereço do servidor para colar no app.
Ao entrar, o app abre uma página do Headscale com um código (`hskey-authreq-...`); a pessoa cola esse código na página `/celular` com o nome e a senha da rede (ou por um convite, com o link da tela de convites). O painel registra o celular na rede
(no lugar de alguém rodar `headscale auth register` no servidor). Redes com aprovação ficam pendentes até o administrador aprovar (o código vale poucos minutos).

**Painel instalável:** no celular, abra `/admin` e use **Instalar app** (Chrome e Edge) ou, no iPhone, **Compartilhar > Adicionar à Tela de Início**. O painel vira um ícone com tela cheia. Por segurança **nada do painel é guardado no aparelho**:
sem conexão, aparece só uma página "Sem conexão".

### Ensaio de restauração

`sudo ./scripts/backup-ensaio.sh` pega o backup mais recente do destino externo, sobe uma **cópia isolada** (só em 127.0.0.1, sem Telegram) e confere que o Headscale abre o banco, a chave de API funciona, as redes e máquinas estão lá, a política foi aplicada e a senha do administrador entra. Apaga tudo no fim e é seguro rodar no VPS de produção. Roteiro completo, inclusive num servidor descartável: [docs/ENSAIO-RESTAURACAO.md](docs/ENSAIO-RESTAURACAO.md).

### Domínio próprio (recomendado)

Os endereços de exemplo usam o [sslip.io](https://sslip.io), em que o **IP faz parte do endereço**. Se o IP do VPS mudar, todas as máquinas perdem o servidor e
precisam ser reconectadas uma a uma. Com um domínio seu, trocar de IP é só mudar o DNS. O `install.sh` já pergunta pelo domínio; para quem instalou com
sslip.io, o `dominio-configurar.sh` faz a troca **sem derrubar ninguém**: confere o DNS, mantém os endereços antigos funcionando, espera o painel responder no endereço
novo e **volta sozinho ao que estava** se algo falhar. Passo a passo (registros A, Cloudflare, reconectar as máquinas antigas e trocar o IP depois) no
[guia de operação](docs/OPERACAO.md#domínio-próprio-e-troca-de-ip).
Funciona também quando o Caddy está instalado no próprio servidor (e não no `docker compose`): o script detecta isso, copia para os nomes novos os blocos que já existem
no `/etc/caddy/Caddyfile` e só troca o `.env` depois que o Caddy responde pelos nomes novos.

```bash
sudo ./scripts/dominio-configurar.sh seudominio.com.br
```

### Autenticação em dois fatores (recomendado)

```bash
sudo ./scripts/gerar-totp.sh      # mostra o segredo e o QR code
sudo docker compose up -d panel
```

Cadastre o segredo no Google Authenticator, Microsoft Authenticator ou similar. A partir daí o login pede o código.

**Depois de ativar o 2FA, gere os códigos de recuperação** (menu com o seu usuário, no topo do painel, > **Códigos de recuperação**): são 10 códigos de uso único para entrar se você perder
o celular. Guarde-os impressos ou num gerenciador de senhas, fora do VPS. Cada uso vai para o registro de atividades e para o Telegram.

Esse comando é para a conta do **dono** (a do `.env`), que só se configura pelo terminal (com `qrencode` instalado ele também desenha o QR code ali).
Para as **contas do painel** (em **Usuários**), o 2FA é configurado no próprio navegador: ao criar o usuário com a opção de 2FA, ou em **Redefinir 2FA**, o painel mostra o
**QR code na tela**, gerado no seu navegador, sem enviar o segredo a nenhum serviço externo. O QR code e o segredo somem ao fechar o diálogo e não são mostrados de novo.

## Uso no dia a dia

### 1. Criar uma rede

No painel, clique em **+ Nova rede**:

- **Nome técnico**: o que o usuário digita para entrar (ex.: `loja-centro`). Não muda depois.
- **Senha da rede**: como no Hamachi, com no mínimo 10 caracteres. Depois de 10 senhas erradas para a mesma rede,
  a entrada por senha trava por 15 minutos (convites continuam funcionando). A rede de suporte já nasce exigindo aprovação.
- **Limite de membros** e **Aceitando novos membros**: controlam quem ainda pode entrar.
- **Exigir minha aprovação**: quem entrar com a senha fica aguardando até você aprovar em **Pedidos de entrada**
  (a página de administração mostra o número de pedidos na aba do navegador). Convites não passam por aprovação,
  porque você já os criou. Pedidos expiram em 24 horas.
- **Rede de suporte**: marque só na rede dos técnicos.

Sugestão: crie uma rede `suporte` (de suporte) para as suas máquinas e uma rede para cada cliente ou loja.

### 2. Colocar uma máquina Windows na rede

**Requisitos:** Windows 10 ou 11 (64 bits). O Windows 7 e o 8 não funcionam: o cliente Tailscale atual
exige o Windows 10, e o servidor recusa as versões antigas que ainda instalavam neles. Nesses computadores,
o app mostra um aviso e não instala nada. Para alcançar um deles, use outra máquina da mesma rede local com
**Rede > Compartilhar a rede local desta máquina** (seção 5), ou atualize o Windows.

**Com o aplicativo (recomendado).** Na máquina, abra `https://vpn.179.66.139.189.sslip.io/entrar`
e clique em **Baixar RGConnect para Windows**, ou envie o link do aplicativo que aparece ao criar um convite.
O app fica perto do relógio, mostra as máquinas online e offline como no Hamachi, e tem atalhos para
Área de Trabalho Remota, pastas compartilhadas e ping. Detalhes em [windows-app/README.md](windows-app/README.md).

**Sem o aplicativo.** Na máquina, abra o **PowerShell** e cole:

```powershell
irm https://vpn.179.66.139.189.sslip.io/entrar.ps1 | iex
```

O script pede permissão de administrador, instala o cliente Tailscale se precisar e pergunta
**nome da rede**, **senha** e **nome da máquina**. No final mostra o IP e o nome dela na rede.
A conexão continua ativa depois de reiniciar o computador.

Com um **convite** (link gerado no painel), não precisa de senha:

```powershell
irm "https://vpn.179.66.139.189.sslip.io/entrar.ps1?convite=CODIGO" | iex
```

Também dá para abrir `https://vpn.179.66.139.189.sslip.io/entrar` no navegador da máquina,
preencher o formulário e copiar os comandos.

**Vários caixas de uma vez, sem nenhuma pergunta.** Crie um convite com usos suficientes (ex.: 10 usos) e rode
num **PowerShell de administrador** em cada máquina, ou mande a sua ferramenta de implantação rodar (ela costuma
rodar como SYSTEM, o que também serve). O comando aparece pronto na janela do convite:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -Command "irm 'https://vpn.179.66.139.189.sslip.io/entrar.ps1?convite=CODIGO&silencioso=1' | iex"
```

Ele instala o Tailscale se precisar, entra na rede com o nome do computador (ou `&nome=caixa-01` no endereço) e libera
o ping, sem perguntar nada nem abrir a janela de administrador. O registro fica em `C:\ProgramData\RGConnect\instalacao.log`.
Termina com código **0** (entrou), **1** (erro) ou **2** (a rede exige aprovação e ninguém aprovou em 30 minutos).
O modo silencioso só funciona com convite: com senha, o script sempre pergunta. No Linux é igual:
`curl -fsSL "https://.../entrar.sh?convite=CODIGO&silencioso=1" | sudo bash`.

### 3. Linux

```bash
curl -fsSL "https://vpn.179.66.139.189.sslip.io/entrar.sh" | sudo bash
```

### 4. Acessar as máquinas

Da sua máquina na rede de suporte (ou de qualquer máquina da mesma rede):

```
ping caixa01.rgconnect.internal
mstsc /v:caixa01.rgconnect.internal          (Área de Trabalho Remota)
psql -h 100.64.0.5 -U postgres nca           (PostgreSQL da loja)
```

O Firewall do Windows continua valendo dentro da VPN. Para acessar um serviço, ele precisa
aceitar conexões vindas de `100.64.0.0/10`. O script de entrada já oferece liberar o ping.
Exemplo para o PostgreSQL (PowerShell como administrador, na máquina da loja):

```powershell
New-NetFirewallRule -DisplayName "RGConnect - PostgreSQL" -Direction Inbound -Protocol TCP -LocalPort 5432 -RemoteAddress 100.64.0.0/10 -Action Allow
```

No PostgreSQL, também é preciso liberar a faixa no `pg_hba.conf` (`host all all 100.64.0.0/10 scram-sha-256`)
e ter `listen_addresses = '*'` no `postgresql.conf`.

### 5. Acessar a rede local inteira de uma loja (sub-redes)

Com uma máquina da loja servindo de **roteador**, os técnicos alcançam tudo o que está na rede local dela:
impressoras, PDVs, câmeras, o servidor do ERP e computadores sem o RGConnect instalado.

1. No painel, abra a rede da loja, clique em **Sub-redes** na máquina que vai ser o roteador
   (de preferência um computador que fica sempre ligado) e informe a faixa da rede local, por exemplo `192.168.0.0/24`.
2. Escolha o modo:
   - **Sem conflito (4via6)**, recomendado: funciona mesmo quando várias lojas usam a mesma faixa.
     O acesso é por nome, no formato `192-168-0-50-via-7`, em que `7` é o *site ID* da rede (aparece no painel).
     Esse nome funciona em RDP, navegador, ping, `psql` etc.
   - **Direto (IPv4)**: o acesso é pelo IP normal (`192.168.0.50`), mas só pode ser usado se nenhuma outra loja
     tiver a mesma faixa aprovada. O painel recusa se houver conflito.
3. O painel já aprova a sub-rede e mostra o comando para rodar **na máquina roteadora** (como administrador), por exemplo:

   ```powershell
   & "C:\Program Files\Tailscale\tailscale.exe" set --advertise-routes=fd7a:115c:a1e0:b1a:0:7:c0a8:0/120
   ```

4. Quando a situação mudar para **ativa**, a sub-rede está pronta.

**Pelo app do Windows**, sem copiar comandos: na máquina da loja, menu **Rede > Compartilhar a rede local desta máquina**.
O app detecta a rede local, anuncia a sub-rede e o painel mostra como "anunciada, aguardando aprovação": basta clicar
em **Aprovar** em **Sub-redes**. O modo sem conflito fica disponível quando a máquina entrou na rede pelo próprio app.

Quem pode usar: só as máquinas da mesma rede e a rede de suporte. Outras lojas não enxergam.
No app do Windows, máquinas que servem sub-redes aparecem com **+ LAN**, e o botão direito mostra os endereços.

Cuidados:

- O Tailscale documenta roteadores de sub-rede em Windows, mas não deixa claro se o modo 4via6 funciona com o roteador em Windows.
  Se o modo sem conflito não funcionar numa loja com roteador Windows, use um pequeno Linux (por exemplo um Raspberry Pi
  ou uma VM) como roteador, ou o modo direto quando a faixa for única.
- No roteador Linux, o comando do painel já inclui a ativação do encaminhamento de IP.
- Para o técnico, o Windows aceita as rotas automaticamente. No Linux, os comandos de entrada já usam `--accept-routes`.
- Os equipamentos da loja enxergam as conexões vindo do IP do roteador, então não precisam de nenhuma configuração.

### 6. Avisos no Telegram (opcional)

O painel pode avisar num chat ou grupo do Telegram quando:

- alguém **pede para entrar** numa rede com aprovação (com o link do painel);
- uma **máquina nova** entra em qualquer rede;
- uma máquina de rede marcada com **"Avisar (Telegram ou WhatsApp) quando máquinas desta rede ficarem offline, com disco quase
  cheio ou com problema"** fica offline por mais de 10 minutos, e quando ela volta;
- numa rede marcada assim, um disco da máquina fica com **menos de 10% livre** (vem do inventário do app, a cada 6 horas) ou a
  verificação do app encontra um **problema** (Tailscale parado ou ausente, nomes que não resolvem, RDP sem porta ou bloqueado
  no firewall, aviso do Tailscale). O aviso sai uma vez; se o problema continuar, lembra de novo depois de 7 dias; quando ele
  some, chega um aviso curto ("o disco C: voltou a ter espaço"). "RDP desligado" e "usa o servidor antigo" não avisam. Essa
  informação é **autodeclarada** pelo app: serve de pista para o suporte, não decide acesso. Máquinas com app anterior ao 1.6.0
  não mandam o inventário, então não avisam de disco;
- numa rede marcada assim, um **certificado digital A1** (ICP-Brasil, e-CNPJ ou e-CPF) instalado no Windows de uma máquina vence em
  **30 dias ou menos** (ou já venceu). O mesmo certificado em várias máquinas da loja avisa uma vez só; se continuar, lembra a cada
  7 dias; quando ele sai da máquina (renovado ou removido), chega um aviso curto. Precisa do app 1.12 ou mais novo.

**Loja inteira offline: um aviso só.** Máquinas da mesma rede que caem quase juntas (até 2 minutos de diferença) chegam num
aviso só, com os nomes ("3 máquinas da rede Loja Centro estão offline há 10 min: caixa01, caixa02 e servidor"). Quando **todas**
as máquinas de uma rede com 2 ou mais máquinas estão offline, o aviso diz que a rede inteira caiu (provável queda de internet ou de
energia no local). A volta também vem num aviso só ("A rede Loja Centro voltou: 3 máquinas estão online de novo").

Para ativar:

1. No Telegram, fale com o **@BotFather**, crie um bot com `/newbot` e copie o token.
2. Mande qualquer mensagem para o bot (ou adicione o bot ao grupo da equipe).
3. Abra `https://api.telegram.org/bot<TOKEN>/getUpdates` no navegador e copie o número de `"chat":{"id":...}`.
4. No VPS, preencha `TELEGRAM_BOT_TOKEN` e `TELEGRAM_CHAT_ID` no `.env` (e, se quiser, `OFFLINE_ALERT_MINUTES`)
   e rode `sudo docker compose up -d panel`.
5. No painel, use **Administração > Testar aviso**, no topo.

**Histórico dos avisos.** O botão **Avisos enviados** (só administradores) mostra os últimos avisos enviados e os que **falharam, com o motivo**
(por exemplo `HTTP 401: Unauthorized` quando o token foi revogado). Se a última tentativa falhou, o botão ganha um ⚠ e o diálogo mostra um aviso.
Como os avisos só saem quando algo acontece, o painel também confere sozinho a conexão com o Telegram a cada 6 horas (`getMe`, sem mandar mensagem), então um
token revogado aparece mesmo sem eventos. Guarda 90 dias (até 1000 avisos). O token nunca é gravado no histórico.

**Aprovar pedidos de entrada pelo Telegram (opcional).** O aviso de "pediu para entrar" pode trazer os botões
**✅ Aprovar** e **❌ Recusar**. Para ligar, informe em `TELEGRAM_APPROVER_IDS` (no `.env`) os ids numéricos de usuário do Telegram
de quem pode decidir, separados por vírgula, e rode `sudo docker compose up -d panel`. Para descobrir o seu id, mande uma
mensagem ao bot e abra `https://api.telegram.org/bot<TOKEN>/getUpdates`: o número está em `"from":{"id":...}`.

- Sem `TELEGRAM_APPROVER_IDS` não há botões (é o padrão).
- Só vale clique de quem está na lista, numa mensagem do chat de `TELEGRAM_CHAT_ID`. Em grupo, os outros membros veem os
  botões mas o painel ignora o clique deles e registra a tentativa na auditoria.
- É só para pedidos de entrada, com o mesmo poder de um técnico. **Esse caminho não passa pelo login nem pelo 2FA do painel:**
  vale a segurança da conta do Telegram (e do celular) de quem aprova. Quem decide fica no registro de atividades como `telegram:@usuario`.
- O painel consulta o Telegram (`getUpdates`); não abre nenhum endereço novo. Se o bot tiver um webhook configurado em outro lugar,
  o `getUpdates` falha: remova o webhook do bot.
- Pedidos expiram em 24 horas; um botão antigo responde que o pedido expirou.

**Consultar pelo Telegram.** As mesmas pessoas de `TELEGRAM_APPROVER_IDS`, no mesmo chat de `TELEGRAM_CHAT_ID`, podem escrever:

| Comando | Responde |
|---|---|
| `/offline` | as máquinas offline agora, por loja, com quando foram vistas pela última vez |
| `/ajuda` | os pedidos de ajuda em aberto, com o texto que a loja escreveu |
| `/status` | quantas lojas, quantas máquinas online e quantos pedidos em aberto; avisa se uma loja inteira está offline |
| `/comandos` | a lista acima |

Os comandos só consultam: nada muda no painel nem nas máquinas. Quem não está na lista, ou escreve em outro chat, não recebe resposta
(a tentativa fica no registro de atividades). Cada pessoa pode mandar até 10 comandos por minuto. Cada resposta fica no registro como
`telegram:@usuario`. Em grupo, o bot recebe comandos mesmo com o modo de privacidade ligado (o padrão do Telegram). Com o bot cadastrado no
@BotFather, `/setcommands` mostra os comandos no menu do Telegram, mas não é obrigatório.

### 7. Avisos no WhatsApp (opcional)

Os avisos de offline (máquina caiu, rede inteira caiu e a volta), de disco quase cheio, de problema na máquina e o resumo semanal também podem chegar no WhatsApp, junto com o Telegram ou sem ele.
Escolha um provedor em `WHATSAPP_PROVIDER` no `.env`:

| Provedor | Para quem | O que configurar |
|---|---|---|
| `callmebot` | Mais simples e grátis, só para o **seu próprio** número. As mensagens passam pelo servidor da CallMeBot (serviço de terceiros, sem garantia de entrega). | Salve o número da CallMeBot nos contatos e mande para ele `I allow callmebot to send me messages` (o número e o passo a passo estão em [callmebot.com](https://www.callmebot.com/blog/free-api-whatsapp-messages/)). Ele responde com a sua **apikey**. |
| `evolution` | Quem já tem (ou quer ter) a [Evolution API](https://doc.evolution-api.com) v2, hospedada por você, com um número conectado. Manda para qualquer número e não depende de terceiros. | O endereço da API, a apikey e o nome da instância. No próprio VPS, use `http://host.docker.internal:PORTA` como endereço. |

No `.env`:

```bash
WHATSAPP_PROVIDER=callmebot          # ou evolution
WHATSAPP_PHONE=5562999998888         # quem recebe: DDI + DDD + número, só números
WHATSAPP_API_KEY=...                 # apikey da CallMeBot ou da Evolution API
WHATSAPP_API_URL=                    # só evolution
WHATSAPP_INSTANCE=                   # só evolution
WHATSAPP_AVISOS=                     # vazio = offline, volta, disco, problemas, saúde do servidor e resumo semanal; "todos" = os mesmos avisos do Telegram
```

Depois rode `sudo docker compose up -d panel`, marque **"Avisar (Telegram ou WhatsApp)..."** nas redes que devem avisar e use
**Administração > Testar aviso** no topo do painel: ele diz se o Telegram e o WhatsApp aceitaram a mensagem. Os avisos do WhatsApp aparecem em
**Avisos enviados** com `[WhatsApp]` na frente, inclusive as falhas com o motivo. A chave nunca é gravada no histórico.
Se o `.env` estiver pela metade, o painel desliga só o WhatsApp e o `diagnostico.sh` diz o que falta.

### Avisos e relatório mensal por e-mail (opcional)

O e-mail é um terceiro canal, com dois usos que funcionam juntos ou separados:
- **avisos** para a equipe (`EMAIL_TO`): por padrão os mesmos do WhatsApp (offline, volta, disco, problemas, pedidos de ajuda, saúde do servidor, resumo semanal);
  com `EMAIL_AVISOS=todos`, os mesmos do Telegram;
- **relatório do mês para o cliente**: no relatório da loja (Disponibilidade > Relatório do mês), um administrador cadastra até 20 e-mails.
  Todo dia 1º, a partir das 8h (Brasília), o relatório do mês anterior vai sozinho para eles; se o painel estava fora do ar, sai até o dia 3.
  O botão **Enviar este mês agora** manda na hora. O e-mail leva a versão do cliente (disponibilidade, quedas, quantos pedidos de ajuda e
  quantos acessos, sem o texto dos pedidos nem os nomes de quem acessou) e o link para o relatório no painel.

Serve qualquer servidor SMTP (o da hospedagem do seu domínio, Gmail com uma "senha de app", Microsoft 365 etc.). No `.env`:

```bash
SMTP_HOST=smtp.seudominio.com.br
SMTP_PORT=                     # vazio = 587 (starttls) ou 465 (ssl)
SMTP_SEGURANCA=                # starttls (padrão), ssl ou nenhuma (só servidor no próprio VPS, sem senha)
SMTP_USER=avisos@seudominio.com.br
SMTP_PASSWORD=...
EMAIL_FROM=                    # vazio = SMTP_USER
EMAIL_TO=voce@seudominio.com.br  # quem recebe os avisos, separados por vírgula; vazio = só os relatórios das lojas
EMAIL_AVISOS=                  # vazio = os mesmos do WhatsApp; "todos" = os mesmos do Telegram
```

Depois rode `sudo docker compose up -d panel` e use **Testar aviso**. O painel só manda a senha depois de ligar a criptografia (STARTTLS ou SSL)
e confere o certificado do servidor; com `SMTP_SEGURANCA=nenhuma`, usuário e senha são recusados. Os envios aparecem em **Avisos enviados**
com `[E-mail]` na frente, inclusive as falhas com a resposta do servidor; a senha nunca é gravada.

### Grupos de lojas por cliente

O botão **Grupos** (administrador) junta as lojas de um mesmo cliente. Uma loja pode estar em mais de um grupo; a rede de suporte não
entra. Com pelo menos um grupo, aparece um filtro **Todos os grupos** embaixo da busca, e cada loja mostra os grupos dela na lista. Para
cada grupo dá para mandar a mesma **Mensagem** para a tela de todas as máquinas das lojas do grupo (app 1.9+) e **Pausar avisos** ou
**Retomar avisos** de todas as lojas de uma vez (sai um aviso só para o grupo). Técnicos veem os grupos e filtram; criar, mudar, apagar,
mandar mensagem e pausar o grupo é só do administrador. Contas cliente não veem os grupos.

### Horas de suporte por cliente

O botão **Horas de suporte** (equipe) soma, por mês (horário de Brasília), o tempo de atendimento de cada cliente. Cliente é o grupo de
lojas (veja **Grupos**); lojas sem grupo aparecem sozinhas. Entram:

- as conexões que partiram de uma máquina da **rede de suporte** para a loja (informadas pelo app do PC de suporte, as mesmas da tela
  Sessões). Pedaços da mesma conexão a menos de 5 minutos um do outro viram um atendimento só, e o motivo é o do acesso aberto pelo
  painel para aquela máquina mais perto do início;
- os lançamentos manuais (telefone, visita, tela pelo navegador, que roda no VPS e não aparece nas conexões): equipe lança; quem lançou
  ou um administrador apaga.

O administrador dá um **valor por hora** a cada grupo e vê o total em reais; técnicos veem só as horas; contas cliente não veem. **Baixar
planilha** gera um CSV com uma linha por atendimento e o total de cada cliente. As conexões são informadas pelo app: servem para o
relatório, nunca decidem acesso.

### Pausar avisos de uma loja

Num feriado, numa reforma ou numa manutenção, **Pausar avisos** (ao lado de "avisa quando fica offline", no topo da rede) silencia os
avisos daquela loja por 1 a 168 horas (até 7 dias). Administrador e técnico pausam e retomam; contas cliente não. Cada pausa vai para o
registro de atividades e chega no Telegram e no WhatsApp ("fulano pausou os avisos da loja X até ...").

- **Ficam em silêncio**: máquina offline e a volta, loja inteira offline, disco quase cheio, problemas da máquina e aparelhos da rede local.
  O painel continua registrando tudo como se tivesse avisado, para não chegar uma enxurrada quando a pausa acabar, e a situação continua na tela.
- **Continuam avisando**: pedido de ajuda, pedido de entrada, máquina nova na rede e as ações da equipe.
- **Quando acaba** (no prazo ou em **Retomar avisos**), chega um aviso só, com o que está fora naquele momento, por exemplo
  "Os avisos voltaram da loja X. Agora: 1 de 3 máquinas offline (caixa 2)". Dali em diante tudo volta ao normal.

### Resumo semanal

Com o Telegram ou o WhatsApp configurado, chega uma mensagem por semana (padrão: **segunda às 8h**, horário de Brasília) com o que
pede atenção em **todas** as redes:

- máquinas **offline há mais de 3 dias** (com quantos dias);
- **disco quase cheio** e **problemas** que o app informou;
- máquinas com o **app desatualizado** e qual é a versão atual;
- o **último backup** do VPS e se a cópia externa saiu. Se o backup tiver mais de 2 dias, ou a cópia externa falhou, a linha vem com 🔴.

Cada seção mostra até 10 máquinas ("e mais N"). Se nada pede atenção, a mensagem diz isso. Disco, versão e problemas vêm do próprio app
(autodeclarado): servem de pista, não de prova.

Para mudar o dia e a hora, use `RESUMO_SEMANAL` no `.env` (`sex 17:00`, por exemplo; `0` desliga) e rode `sudo docker compose up -d panel`.
Se o painel estiver fora do ar na hora marcada, o resumo sai quando ele voltar, até 24 horas depois; passado isso, fica para a semana seguinte.
Em **Avisos enviados**, o botão **Ver resumo semanal** mostra como ele sairia agora e deixa **enviar na hora** (só administradores; fica na auditoria).

O painel não enxerga o cron do VPS: quem conta quando foi o último backup é o próprio `scripts/backup.sh`, que grava
`data/panel/backup-status.json` (só a data e se a cópia externa saiu, sem nenhum segredo). Até o primeiro backup depois de atualizar,
o resumo diz que ainda não tem notícia do backup.

### 8. Área de Trabalho Remota pelo painel

Na lista de membros (e na busca), o botão **RDP** pede o **motivo do acesso** e baixa um arquivo `.rdp` já apontando para o IP da
máquina na VPN. Basta abrir o arquivo num computador que esteja na rede de suporte (ou na mesma rede).

- Administradores e técnicos precisam escrever o motivo (de 3 a 200 caracteres). A caixa sugere os últimos motivos da própria pessoa e
  alguns comuns ("Problema na impressora", "Erro na emissão de nota").
- Contas cliente acessam as próprias máquinas sem precisar de motivo (se escreverem, fica registrado do mesmo jeito).
- O motivo vai para o registro de atividades (ação `rdp_download`) e para o **relatório do mês** da loja. Fica guardado por cerca de 13 meses.

### Reiniciar uma máquina pelo painel

O botão **Reiniciar** (administradores e técnicos) reinicia o Windows da máquina **agora** ou num **horário marcado** (até 7 dias à frente).
Na hora, a máquina mostra um aviso por cima das outras janelas com uma **contagem de 5 minutos** e dois botões: **Reiniciar agora** e
**Adiar 15 minutos** (uma vez só; depois do adiamento o aviso volta sem esse botão). A janela não fecha pelo X. No fim, o app avisa o painel
e roda `shutdown /r` (reinicia em 15 segundos; não precisa de administrador). Precisa do app 1.15 ou mais novo.

- A lista de membros mostra o selo **🔄 reinício marcado** (ou "esperando a máquina", "com aviso na tela") e o botão **Cancelar reinício**.
  Cancelar depois que o aviso apareceu não para uma contagem que já está correndo na loja.
- Se a máquina não estiver ligada até 1 hora depois do horário, o pedido vence e chega um aviso.
- Registro de atividades: `reboot_request` e `reboot_cancel` (quem pediu). Telegram: o pedido, o adiamento, "está reiniciando" e o vencimento.
- Contas cliente não veem nem pedem reinício. O app se identifica pelo IP da VPN: um app falso poderia gastar o pedido, nunca reiniciar a máquina real.

### Print da tela sob pedido

O botão **Print** (administradores e técnicos, máquina online) pede uma imagem da tela. A máquina mostra a pergunta "O suporte pediu uma
imagem da tela deste computador... Enviar?" por cima das outras janelas, com **Enviar** e **Não enviar** (o padrão, se alguém apertar
Enter, é não enviar). **Sem resposta em 1 minuto, nada sai.** Se a loja aceitar, o app tira o print de todas as telas, reduz para no máximo
1920 pixels de largura (JPEG até 3 MB) e manda. A imagem aparece no próprio diálogo e na lista de prints anteriores da máquina.

- As imagens ficam **7 dias** e só administradores e técnicos veem; contas cliente não pedem nem veem.
- Registro de atividades: quem pediu (`screenshot_request`), a resposta da loja com o usuário do Windows que estava na máquina
  (`screenshot_sent` ou `screenshot_declined`, informado pelo app) e cada vez que alguém abre a imagem (`screenshot_view`).
- Precisa do app 1.16 ou mais novo. Pedido que a máquina não recebe em 10 minutos vence.

### Ações rápidas: fila de impressão e serviços

O botão **Ações** (administradores e técnicos, máquina online) oferece **Limpar a fila de impressão** (para o serviço Spooler, apaga os
trabalhos presos e liga de novo) e **Reiniciar o serviço** de cada serviço que o administrador cadastrou na configuração da rede, no campo
**Serviços que a equipe pode reiniciar** (o nome do serviço no Windows, como aparece em `services.msc` > Propriedades > Nome do serviço;
ex.: o serviço do PDV ou do ERP, `MSSQL$NCA`). Até 10 por rede. Serviço fora da lista não pode ser pedido.

- O app roda sem administrador. Na **primeira vez** (e quando um serviço novo é cadastrado), a máquina pergunta "O suporte quer usar as
  ações rápidas neste computador... Preparar agora?". Com **Preparar**, o Windows mostra o aviso de administrador (UAC) uma vez e o app
  cria em `C:\ProgramData\RGConnect\acoes` um script fixo, a lista dos serviços daquele momento e a tarefa do Windows
  `RGConnect\Acoes Rapidas`, que roda como SYSTEM a cada minuto e só abre o PowerShell quando há pedido. Sem preparo, o painel mostra
  "Falta preparar na loja" e nada é feito.
- O script só sabe limpar a fila de impressão e reiniciar um serviço da lista preparada. Nada do pedido é executado. Só administradores e
  o sistema gravam a pasta; o usuário só deixa pedidos e lê os resultados.
- O painel mostra o resultado (feito, falhou, falta preparar, a máquina não buscou) e as ações anteriores da máquina. Registro de
  atividades: `quick_action_request` (quem pediu) e `quick_action_result` (o resultado contado pelo app).
- Para desfazer numa máquina: `schtasks /delete /tn "RGConnect\Acoes Rapidas" /f` como administrador e apagar a pasta.
- Precisa do app 1.18 ou mais novo. Pedido que a máquina não busca em 10 minutos vence.

**Limite:** qualquer programa do usuário da máquina pode pedir uma dessas mesmas ações (limpar a fila ou reiniciar um serviço da lista),
porque a pasta de pedidos é dele. O resultado vem do app (autodeclarado).

### Autorização da loja antes do acesso (opcional, por rede)

Na configuração da rede (só administradores), a opção **Pedir a autorização da loja antes de cada acesso remoto da equipe** vem
desligada. Ligada, quando alguém da equipe clica em **RDP** ou **Tela** numa máquina dessa rede, o painel pede o motivo do acesso e
manda a pergunta para a máquina: "O suporte (fulano) quer acessar este computador pela Área de Trabalho Remota. Permitir?", com o
motivo informado, por cima das outras janelas. **Negar** é o padrão se alguém apertar Enter. O painel espera na própria janela:

- A máquina recebe o pedido na próxima consulta do app (até 1 minuto) e a loja tem **2 minutos** para responder. Sem resposta, o
  acesso não é liberado; dá para pedir de novo.
- Com o **Permitir**, quem pediu tem 10 minutos para baixar o `.rdp` ou abrir a tela, **uma vez**, só naquela máquina e só naquele tipo
  de acesso. Outra pessoa da equipe não usa a autorização.
- **Emergência:** o administrador pode clicar em **Pular a autorização** e escrever o motivo. O pulo vai para o registro de atividades
  (`consent_skip`) e para o Telegram/WhatsApp.
- Registro de atividades: o pedido (`consent_request`), a resposta da loja com o usuário do Windows (`consent_allowed`,
  `consent_denied` ou `consent_no_answer`, informado pelo app) e, no `rdp_download` ou `remote_open`, qual autorização foi usada.
- O **print da tela** já exige o **Enviar** da loja, que vale como autorização. A conta **cliente** (a própria loja) não precisa pedir.
- Precisa do app 1.17 ou mais novo na máquina. Com um app mais antigo, o pedido fica sem resposta e só o pulo do administrador libera.

**Limite:** isto é um aviso com registro, **não um bloqueio da VPN**. O aceite vem do app da máquina (que se identifica só pelo IP da
VPN) e quem já está no PC de suporte consegue abrir a Área de Trabalho Remota direto pelo IP, sem o painel. O que o painel garante é que
o arquivo `.rdp` e o link da tela só saem com o aceite daquela máquina (ou o pulo registrado do administrador).

### Ver a tela pelo navegador (opcional)

O botão **Tela** (administradores e técnicos, máquinas online) abre a Área de Trabalho Remota numa aba do navegador, sem baixar `.rdp` e
sem estar na rede de suporte: quem faz a conexão RDP é o **Apache Guacamole**, rodando no próprio VPS. O Guacamole pede o usuário e a
senha do Windows na tela; o painel não guarda nenhuma senha. A cada clique, o painel gera um **link de uso único, só para quem clicou,
que vale 1 minuto**; ele leva ao Guacamole com um pacote assinado e criptografado com `GUACAMOLE_JSON_KEY`, só com aquela máquina, que
também vence em 1 minuto (o Guacamole aceita o mesmo pacote mais de uma vez dentro desse minuto; o uso único é garantido pelo link do painel). Contas cliente não têm o botão. Como no RDP, o painel pede antes o motivo do acesso, que vai para o relatório mensal da loja. Cada abertura vai para o registro
de atividades (`remote_open`, com quem abriu e qual máquina); a duração aparece no **registro de sessões** da máquina quando o app dela
informa as conexões (1.5+). Não há gravação de vídeo.

Para ligar, no VPS:

1. O VPS precisa estar **na rede de suporte** pelo Tailscale (é ele que alcança as lojas). Confira com `tailscale status`; se ainda não
   estiver, crie uma chave na rede de suporte (Chaves, no painel) e rode
   `sudo tailscale up --login-server https://SEU_HS_HOST --authkey CHAVE --hostname vps-rgconnect`.
2. No `.env`: `COMPOSE_PROFILES=tela` e `GUACAMOLE_JSON_KEY=` com o resultado de `openssl rand -hex 16` (instalações novas já vêm com a chave).
3. `cd /opt/rgconnect && sudo docker compose up -d` (baixa e sobe o `guacd` e o `guacamole`; o Guacamole escuta só em `127.0.0.1:8085`).
4. **Caddy do servidor**: no bloco do painel (`VPN_HOST`), coloque o caminho do Guacamole antes do painel, assim:

   ```
   handle /guacamole/* {
   	reverse_proxy 127.0.0.1:8085
   }
   handle {
   	reverse_proxy ENDEREÇO_ATUAL_DO_PAINEL
   }
   ```

   e rode `sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy`. (Com o Caddy do compose, o `caddy/Caddyfile`
   do repositório já tem esse caminho.)
5. Na máquina da loja, a **Área de Trabalho Remota precisa estar ligada** e a porta 3389 liberada para a rede de suporte (as regras por
   porta da rede, se houver, precisam incluir 3389).

Sem `GUACAMOLE_JSON_KEY`, o botão não aparece e nada muda.

**Gravação das sessões.** Com a tela pelo navegador ligada, cada sessão aberta pelo botão **Tela** é gravada pelo `guacd` (o que aparece
na tela e o mouse; as teclas digitadas **não** são gravadas) em `data/panel/gravacoes` no VPS. O painel guarda quem abriu, a máquina, o
motivo e quando, e apaga os arquivos com mais de `GUACAMOLE_GRAVACOES_DIAS` dias (padrão 7) desde a última escrita. Só administradores
veem o botão **Gravações** e assistem no navegador (página `/gravacao`, com o tocador do próprio Guacamole dentro do painel); cada vez que
alguém assiste vai para o registro de atividades. `GUACAMOLE_GRAVAR=0` desliga. Para ligar numa instalação que já tem a tela: atualize e
rode `sudo docker compose up -d` (o `guacd` passa a montar a pasta). Uma hora de tela costuma gerar dezenas de MB, então de olho no disco. As gravações não entram no backup do VPS.

### 9. Contas para a equipe e busca

**Usuários** (**Administração > Usuários**, no topo, só para administradores): cada técnico tem seu próprio login, e o registro de atividades
mostra quem fez cada ação. Os papéis são:

| Papel | Pode |
|---|---|
| Administrador | Tudo: redes, máquinas, sub-redes, chaves, usuários, registro de atividades |
| Técnico | Ver redes e máquinas, buscar, RDP, aprovar ou recusar pedidos de entrada, criar convites, encerrar acesso temporário |
| Cliente | Só as redes marcadas para ele (botão **Redes** na lista de usuários): ver as máquinas, buscar, RDP e o registro de sessões delas. Não vê convites, pedidos, outras redes nem usuários |

- **Meu 2FA** (topo do painel): cada pessoa ativa ou troca o próprio 2FA, confirmando a senha (e o código atual, se já tiver).
  Com `REQUIRE_2FA=1` no `.env`, quem ainda não tem 2FA só consegue configurá-lo antes de usar o painel (o dono do `.env` não é afetado).
- Mudar as redes de um cliente, ou o papel de alguém, vale na próxima ação dessa pessoa, sem precisar sair e entrar.

- O 2FA (aplicativo autenticador) pode ser exigido por usuário. O segredo aparece uma única vez, ao criar ou redefinir.
- Desativar ou remover um usuário encerra a sessão dele na hora.
- Trocar a senha ou o 2FA de uma conta **encerra as outras sessões dela** (outros navegadores e aparelhos); só a de quem fez a troca
  continua. Se um administrador redefine a senha de alguém, todas as sessões dessa conta caem. Desativar também derruba as sessões,
  e elas não voltam a valer se a conta for reativada.
- Um administrador **não desativa, rebaixa nem remove a própria conta** pelo painel (evita se trancar para fora por engano):
  peça a outro administrador. Desativar, rebaixar ou remover outra conta pede confirmação. O dono do `.env` nunca é afetado por essas ações.
- Cada usuário troca a própria senha em **Minha senha**. A conta dona (`ADMIN_USER` do `.env`) continua sendo
  administrada pelo `.env` e não pode ser removida pelo painel.

**Registro de atividades** (só administradores): filtre por ação, quem, texto livre (autor, detalhes, IP) e período (os dias valem no fuso
do seu navegador), carregue mais 100 de cada vez e exporte o resultado em **CSV** (separado por `;` e com BOM, para abrir direto no Excel em
português; datas em UTC). Texto que começaria uma fórmula na planilha (`=`, `+`, `-`, `@`) é neutralizado, porque parte do registro vem de
quem não tem login (nome de máquina em pedido de entrada). Exportar também fica registrado. O registro guarda 180 dias.

**Busca**: o campo acima da lista de redes procura em todas as redes ao mesmo tempo, por nome da máquina, IP,
nome da rede, sub-rede ou anotação (sem diferenciar acentos e maiúsculas). Cada resultado tem RDP e o atalho para a rede.

**Anotações**: na lista de máquinas, o botão **Anotação** guarda um texto livre de até 500 caracteres sobre a máquina, por exemplo
"caixa 2, impressora fiscal no USB". A anotação aparece embaixo do nome, mostra quem alterou por último e entra na busca.
Administradores e técnicos leem e escrevem; contas cliente não veem. Para apagar, deixe em branco e salve. Cada alteração vai para o
registro de atividades (quem, qual máquina e o tamanho do texto, nunca o texto). Remover a máquina apaga a anotação dela.
Não guarde senhas nas anotações.

### Convites e chaves

- **Convite**: link com validade (1 hora a 30 dias) e número de usos. Dispensa a senha da rede.
- **Chave para instalação em massa**: chave do Headscale para scripts e servidores, opcionalmente reutilizável.
  Quem tiver a chave entra na rede, então trate como senha.
  As chaves ativas aparecem em **Convites > Chaves para instalação em massa ativas** (só administradores), com tipo, criação e validade;
  **Revogar** a expira na hora, se ela vazar. As máquinas que já entraram continuam na rede. O valor da chave só aparece na criação.

### Remover uma máquina

No painel, **Remover**. Ela perde o acesso na hora. Para voltar, precisa entrar de novo.

**Revogar a chave** (só administradores): para um computador perdido ou roubado. Cada máquina tem a própria chave; revogar expira só a dela
na hora, sem afetar as outras, e ela continua na lista com o selo **chave revogada** (para o histórico). Para voltar, a máquina entra de novo.

### Acesso temporário (suporte)

Ao criar um convite, marque **Acesso temporário** e escolha por quantas horas (até 168). A máquina que entrar por esse convite sai da rede
sozinha quando o prazo acaba (o painel confere a cada minuto, registra na auditoria e avisa no Telegram). Na lista de membros ela aparece com
**temporária até ...**; dá para **Encerrar acesso** antes (técnicos e administradores) ou **Estender** (administradores). Se ninguém entrar com o
convite, nada acontece. Cuidado: uma máquina permanente que entrar de novo por um convite temporário passa a ser temporária.

### Registro de sessões

**Sessões** (topo do painel, ou o botão em cada máquina): quando cada máquina esteve online e por quanto tempo (o painel registra sozinho),
e as conexões entre máquinas informadas pelo app Windows 1.5.0 ou mais novo (quem conectou em qual máquina, quando e por quanto tempo).
As conexões são **autodeclaradas** pelo app: só aparecem se origem e destino são máquinas conhecidas, servem para consulta e nunca decidem acesso.
Guarda 180 dias. Baixar o `.rdp` pelo painel também fica registrado na auditoria.

**Limpar máquinas antigas.** Máquinas que nunca voltam continuam contando no limite de membros da rede. Em **Membros > Limpar antigas**
(só administradores), escolha há quantos dias a máquina está offline (de 7 a 3650; padrão 30), confira a lista e marque o que remover.
Nada vem marcado, máquinas que servem uma sub-rede são sinalizadas, e quem voltou ao ar entre a busca e a remoção é preservado.
Fica registrado na auditoria quais máquinas saíram.

### Navegar pela internet de uma loja

Para acessar um site como se estivesse na loja (por exemplo, um portal que só aceita o endereço dela), um administrador abre
**Membros** da loja e clica em **Navegar pela internet** na máquina escolhida, com o tempo (1 a 24 horas; 4 por padrão).
- **Quem usa:** só quem está na rede de suporte. Nenhuma loja usa a internet de outra, nem a da própria máquina liberada.
- **No suporte:** o menu da bandeja do app ganha **Navegar pela internet de uma loja**, com as máquinas liberadas. Escolhida uma,
  a internet do computador sai pela loja (a rede local continua direta) até você clicar em **Voltar a usar a internet deste computador**.
  Quando a liberação acaba, o app volta sozinho para a internet do próprio computador.
- **Na loja:** a máquina precisa do app 1.8.0 ou mais novo, ligado. Enquanto estiver liberado, a bandeja mostra
  "O suporte pode usar a internet desta máquina até HH:MM". Se o Windows não deixar o app ligar isso sozinho, aparece um aviso
  para quem está na máquina clicar e confirmar.
- **Fim:** desliga sozinho no horário, ou antes em **Desligar internet**. Quem ligou e quem desligou vai para o registro de atividades
  e para o Telegram e o WhatsApp.

Tudo o que você acessar por esse caminho sai com o endereço da loja e usa a internet dela. Quem decide é a aprovação da saída no
servidor de controle, feita pelo painel; o app só anuncia e mostra o aviso.

### Horário de acesso por rede

Em **Configurar** de uma rede (só administrador), **Horário de acesso** marca os dias da semana e o horário (Brasília) em que gente de
fora pode alcançar a loja. Vem desligado. Fora do horário:
- **ninguém de fora alcança a loja**: nem a rede de suporte, nem as redes ligadas, nem a rede local dela (sub-redes);
- quem já estava conectado de fora perde o acesso em cerca de 1 minuto (o painel confere a cada minuto e refaz a política);
- dentro da loja as máquinas continuam se enxergando, e a loja continua alcançando as redes para onde ela tem ligação;
- a navegação pela internet da loja para, e não pode ser ligada até a loja abrir.

Horário que passa da meia-noite (22:00 às 06:00) vale a partir do dia marcado; o mesmo horário nos dois campos libera o dia inteiro.
A rede de suporte não tem horário. A lista de redes mostra **fechada** e o topo da rede mostra o horário e a situação.

**Abrir fora do horário**: no topo da rede fechada, um administrador abre por 1 a 24 horas (4 por padrão), ou encerra antes em
**Encerrar exceção**. Abrir e encerrar vão para o registro de atividades e para o Telegram e o WhatsApp; cada vez que a loja entra ou sai
do horário fica no registro (`network_opened`, `network_closed`).

Enquanto alguma loja está fechada, a regra da rede de suporte deixa de ser "tudo" e vira a lista das redes abertas mais
`autogroup:internet`. Uma máquina que esteja na VPN fora de qualquer rede do painel deixa de ser alcançada pelo suporte nesse período.

### Pedir ajuda e mensagem para a tela da loja

**Pedir ajuda** (app 1.9.0 ou mais novo): no menu da bandeja, **Pedir ajuda ao suporte...** abre uma caixa para escrever em poucas
palavras o que está acontecendo (até 300 caracteres). O pedido chega no Telegram e no WhatsApp com o nome da máquina e a rede, e fica em
**Pedidos de ajuda** (topo do painel, com o número dos que estão em aberto), onde a equipe marca como resolvido. Cada máquina pode pedir uma
vez a cada 5 minutos. A VPN precisa estar ligada. O painel não tem como provar que o pedido veio daquela máquina (o app informa o próprio IP),
então o pedido aparece como **informado pelo app** e nunca decide acesso. Links no texto são trocados por "[link removido]".

**Mensagem para a tela**: em **Membros**, o botão **Mensagem** (administrador e técnico; só em máquina online) manda um aviso de até 300
caracteres, como "vou acessar seu computador agora". Em até um minuto ele aparece numa janela por cima das outras na máquina, com quem
mandou e a hora, e vale por 24 horas se a máquina estiver desligada. O diálogo mostra as últimas mensagens e se já foram entregues; cada envio
vai para o registro de atividades. Não mande senhas nem dados sigilosos por aqui.

**Mensagem para várias máquinas**: **Mensagem para a loja** (no cartão Membros; administrador e técnico) manda o mesmo aviso para todas as
máquinas daquela rede, e **Mensagem para todas** (topo do painel; só administrador, que confirma antes) manda para todas as máquinas de
todas as lojas, por exemplo "o sistema fica fora do ar hoje às 22h". A rede de suporte fica de fora do envio para todas. As máquinas
desligadas recebem quando ligarem, dentro de 24 horas. O painel diz para quantas foi e quantas estavam ligadas. No máximo 500 máquinas por
envio e 10 envios a cada 15 minutos por pessoa. O registro de atividades guarda quem mandou, para onde, para quantas máquinas e o tamanho do
texto, nunca o texto.

### Conversa com a loja (app 1.19)

Na bandeja do app, **Conversar com o suporte...** abre uma janela de conversa. A equipe responde pelo painel: botão **Conversa** na
máquina, ou **Conversas** no topo (com o número de conversas que têm mensagem nova da loja). Enquanto a janela está aberta, o app busca
a conversa a cada 5 segundos; fechada, a resposta da equipe abre a janela em até 1 minuto, com um aviso na bandeja. A primeira mensagem da
loja depois de 15 minutos sem conversa avisa a equipe (Telegram, WhatsApp e e-mail). O histórico fica 180 dias. Contas cliente não veem.
A máquina é identificada pelo IP da VPN que o app informa (como o pedido de ajuda): serve para conversar, nunca decide acesso.

### Erros do Windows e do PDV (app 1.20)

A cada 15 minutos o app lê os logs **Aplicativo** e **Sistema** do Windows (sem administrador) e manda ao painel só: programa que travou
ou parou de responder (com o nome do programa), erro do .NET num programa, desligamento inesperado (queda de energia, travamento),
tela azul e erro de disco. O botão **Erros** da máquina mostra os últimos 30 dias, e a lista da rede ganha um selo com os erros das
últimas 24 horas. Em **Programas do PDV desta rede** (dentro de Erros; só o administrador muda) cadastre o nome do arquivo do PDV
(ex.: `NCAPDV.exe`). Avisos, nas redes com "Avisar" e respeitando a pausa: desligamento inesperado, tela azul e disco sempre; programa
travando só se for um dos programas do PDV. O mesmo problema na mesma máquina avisa no máximo uma vez por hora. Informado pela própria
máquina: serve de pista, nunca decide acesso.

### Periféricos do caixa (app 1.21)

O botão **Periféricos** da máquina mostra as impressoras (com a situação: ligada ou offline), as portas COM (pinpad, balança) e os
aparelhos USB ligados agora, lidos pelo app sem administrador. Marque **Vigiar** nos que importam: se um deles sumir (ou a impressora
ficar offline) por mais de 5 minutos, sai um aviso, uma vez, e outro quando voltar (redes com "Avisar", respeitando a pausa). A máquina
manda a lista a cada 30 minutos, ou a cada 2 minutos quando tem aparelho vigiado; abrir a lista no painel pede uma lista nova na hora.
Administrador e técnico marcam; contas cliente não veem. Informado pela própria máquina: serve de pista, nunca decide acesso.

### Scripts aprovados (app 1.22)

O botão **Scripts** abre a biblioteca de scripts PowerShell. Só o administrador cadastra, muda e apaga; cada versão fica guardada e no
registro de atividades. O app roda o script **como foi cadastrado, sem parâmetros**: como o usuário da máquina e sem janela, ou, se o
script estiver marcado como **Precisa de administrador**, com o aviso do Windows (UAC) que alguém na loja aceita. Se a rede pede a
autorização da loja, aparece antes na máquina "O suporte quer rodar ... Permitir?" (2 minutos). Cada execução tem até 5 minutos; a
saída (até 64 KB) e o código de saída ficam guardados 90 dias. Administrador e técnico rodam numa máquina (botão **Script** da máquina);
em várias de uma vez, só o administrador. Se o script mudar antes de a máquina buscar o pedido, ele não roda. Contas cliente não veem.

### Instalar programas (app 1.23)

O botão **Instalar** (em **Lojas > Instalar programas**, no topo, ou no **Mais** da máquina) abre os instaladores cadastrados. Só o administrador cadastra: envia o arquivo `.msi` ou
`.exe` (até 300 MB) e informa os parâmetros da instalação silenciosa (para `.msi` o app já usa `msiexec /i arquivo /qn /norestart`;
para `.exe`, os parâmetros do fabricante, como `/S`). O painel confere pelo começo do arquivo que ele é mesmo um `.msi` ou `.exe`,
calcula o SHA-256 e guarda em `data/panel/instaladores` no VPS (fora do backup: guarde a origem). Administrador e técnico mandam
instalar em máquinas de uma loja; para várias lojas de uma vez, só o administrador. Na máquina, o app pergunta "O suporte quer instalar
... Permitir?" (5 minutos), baixa o arquivo **só do próprio painel**, por um link que vale para aquele pedido (45 minutos), confere o
tamanho e o SHA-256 e instala com o aviso de administrador do Windows (UAC), que alguém na loja aceita. Uma instalação por vez por
máquina; o pedido espera até 1 hora a máquina ligar. O resultado (instalado, pede para reiniciar, falhou com o código, a loja negou)
aparece em **Instalações**. Apagar um instalador tira o arquivo do VPS e cancela o que ainda não começou. Contas cliente não veem.

### Backup do banco da loja (app 1.24)

O app roda o `pg_dump` do PostgreSQL da loja todo dia, num horário entre 1h e 5h, e manda o arquivo **pela VPN** para o VPS. Lá o
serviço de arquivos passa o arquivo direto pelo `age` enquanto ele chega (o conteúdo aberto nunca fica no disco do VPS), com a mesma
chave pública do backup externo, e guarda os **7 mais novos de cada máquina** em `/opt/rgconnect/backups-lojas/REDE/MAQUINA/`
(`AAAAMMDD-HHMMSS-banco.dump.age`, até 4 GB cada). Só quem tem a chave privada abre: `age -d -i chave.txt arquivo.dump.age > banco.dump`
e depois `pg_restore`. O cliente não baixa backup.

Para ligar:
1. No VPS, com o backup externo configurado (`BACKUP_AGE_RECIPIENT` no `.env`): `sudo ./scripts/arquivos-configurar.sh suporte`
   (o script mostra o IP do VPS na VPN).
2. Ponha `BACKUP_SERVIDOR_IP=` com esse IP no `.env` e rode `sudo docker compose up -d`.
3. No painel, botão **Backup do banco** da máquina que tem o banco (só administradores): nome do banco, usuário, porta e horário.
4. Na máquina, o app pede a senha do banco uma vez (ou pelo menu da bandeja, **Senha do backup do banco...**). Ela fica cifrada pelo
   Windows (DPAPI, só aquele usuário do Windows abre) e vai para o `pg_dump` pela variável `PGPASSWORD`; o painel nunca vê.

A política da VPN ganha uma regra só para isso: a máquina ligada alcança apenas o IP do VPS, apenas na porta TCP 41680. Uma falha
(senha não digitada, `pg_dump` não encontrado, erro do `pg_dump`, servidor sem resposta) ou **26 horas sem backup** geram aviso no
Telegram, WhatsApp e e-mail. **Lojas > Backups do banco**, no topo, mostra todas as máquinas e o último resultado.

### Vigiar aparelhos da rede local

No topo de cada rede, o cartão **Aparelhos da rede local** mostra a impressora fiscal, o servidor do ERP, as câmeras ou o que mais
você cadastrar, com a situação de cada um. A equipe vê; só administrador cadastra (**Vigiar aparelho**) e remove. Contas cliente não veem.
- **Cadastro**: nome, endereço na rede da loja e porta (ex.: impressora fiscal, 192.168.0.50, porta 9100). Só endereços de rede local
  (10.x, 172.16 a 172.31, 192.168.x); endereço da internet é recusado. No máximo 20 por rede. Cadastrar e remover vão para o registro.
- **Quem testa**: uma máquina da loja com o app 1.10 ou mais novo. Entre as que estão ligadas e perguntaram ao painel nos últimos
  150 segundos, o painel escolhe a de menor IP da VPN; só ela recebe a lista. Se ela desligar, a próxima assume sozinha.
- **O teste**: a cada minuto, junto com a consulta do Wake-on-LAN, o app só tenta abrir a conexão naquela porta (no máximo 3 segundos),
  sem mandar nenhum dado, e só se o endereço estiver numa rede local da própria máquina. Nunca testa pela VPN.
- **Situação**: respondendo, falhou no último teste, sem resposta (3 falhas seguidas), fora da rede local da máquina que testa, ou sem
  verificação (nenhum teste há mais de 3 minutos, por exemplo porque nenhuma máquina com o app novo está ligada).
- **Aviso**: depois de 3 testes seguidos sem resposta, e de novo quando o aparelho volta, no Telegram e no WhatsApp, só nas redes
  marcadas com **Avisar quando ficar offline**. Não repete enquanto continuar fora.

O resultado é informado pelo app da loja: serve para mostrar e avisar, nunca para decidir acesso.

### Disponibilidade por loja

**Disponibilidade** (topo do painel): para cada rede, quanto do mês cada máquina ficou online, quantas vezes caiu e o maior tempo seguido
offline, com a pior máquina primeiro. Escolha o mês (horário de Brasília, até 6 meses para trás) e, se quiser, uma rede só.
**Baixar planilha** gera um CSV (abre no Excel) com uma linha por máquina; o download fica na auditoria.
A conta vem dos períodos online que o painel lê do servidor de controle a cada minuto, não do app. Quando a máquina entrou depois do
início do mês, ou o painel começou a registrar no meio dele, a medição vale só a partir daí ("medido desde"). Máquinas já removidas não
aparecem. Uma **queda** é cada vez que a máquina saiu da VPN, mesmo que por poucos minutos. Contas cliente veem só as redes delas.

**Relatório do mês**: ao lado do nome de cada rede, em Disponibilidade, abre uma página para imprimir ou salvar em PDF
(**Imprimir ou salvar em PDF**, e no navegador escolha "Salvar como PDF") e mandar ao cliente. Ela traz, para o mês escolhido:
- a disponibilidade de cada máquina (a mesma conta acima);
- os pedidos de ajuda do mês, quantos foram resolvidos e quantos estão em aberto;
- os acessos abertos pelo painel (botão **RDP**), com quando, a máquina e o motivo informado pela equipe;
- os acessos de suporte às máquinas da loja e o tempo somado (informados pelo app 1.5 ou mais novo, autodeclarados).

Administradores e técnicos veem o detalhe: o texto de cada pedido, quem resolveu, quem abriu cada acesso e de qual máquina veio cada
conexão. Contas cliente abrem o relatório só das redes delas, com os números, sem o texto dos pedidos nem os nomes de quem acessou; dos
acessos abertos pelo painel, o cliente vê quando, a máquina e o motivo. Cada relatório aberto vai para o
registro de atividades.

### Atualização sem perguntar (versões assinadas)

O app Windows 1.5.0 instala versões novas sozinho **só** quando a versão vem assinada com a chave cuja parte pública está embutida no app.
Sem chave (o padrão), ele continua avisando e perguntando.

**No Windows, com duplo clique** (sem Git Bash nem openssl), pela pasta `ferramentas/assinatura-windows`:

1. `gerar-chave.cmd`, uma vez: cria a chave privada em `%USERPROFILE%\.rgconnect-assinatura` (só a sua conta do Windows acessa) e
   copia a parte pública. Cole a parte pública no chat; ela entra no `UpdateKey.cs` num PR, com a versão do app aumentada.
2. `assinar-versao.cmd`, a cada versão nova do app: digite o número do PR (ou Enter para a `main`). Ele baixa do GitHub o exe e a versão
   daquele PR, confere que o app tem a sua parte pública, assina e copia a assinatura. Cole no chat; ela vira o `RGConnect.sig` do PR.

A chave privada nunca sai do seu computador. A parte pública e a assinatura podem ser mostradas a qualquer um. PRs que vêm de cópias
(forks) do repositório não são assinados.

**No Linux ou no Git Bash**, no computador onde você compila o app (não no VPS):

```
./scripts/assinar-app.sh gerar      # uma vez: cria a chave fora do repositório e grava a parte pública no app
# suba a versão em AppInfo.cs e rode windows-app/build-linux.sh
./scripts/assinar-app.sh assinar    # a cada versão: gera panel/clients/windows/RGConnect.sig
```

Faça o commit do exe, da versão e do `.sig` juntos. Guarde a chave privada em lugar seguro: quem tiver a chave publica versões que os apps
instalam sozinhos, e sem ela os apps voltam a perguntar. Isso é diferente da assinatura digital do exe (Authenticode), que tira o aviso do
SmartScreen e depende de comprar um certificado.

### Versão do app nas máquinas

A partir do app 1.2.4, cada máquina informa ao painel a versão do app (ao conectar e a cada 6 horas). Na lista de **Membros**
aparece `app 1.2.4`, e as que estão atrás da versão publicada pelo painel ficam com **desatualizado** e num aviso no topo da lista.
É uma informação **autodeclarada**, só para exibição: nunca decide acesso. Máquinas com app anterior à 1.2.4, ou que entraram
pelo script (Linux, PowerShell), não mostram versão.

**Saúde da máquina.** Junto com a versão, o app manda o resultado de **Ferramentas > Verificar esta máquina** (que só lê), e a lista de
**Membros** mostra um selo para cada problema, como "RDP bloqueado no firewall" ou "nomes não resolvem". Até o app 1.10 isso só ia quando
alguém abria a verificação; a partir do **1.11** vai sozinho a cada 6 horas. O 1.11 também confere:

| Selo | Quando aparece |
|---|---|
| Windows esperando reiniciar | uma atualização do Windows só termina depois de reiniciar |
| Windows sem atualizações | a última atualização instalada tem mais de 45 dias |
| antivírus desligado | a Central de Segurança do Windows não mostra nenhum antivírus ligado (no Windows Server ela não existe, e o selo não aparece) |
| Tailscale antigo | o cliente Tailscale é anterior ao 1.80 |

Esses quatro só aparecem na tela: **não geram aviso** no Telegram nem no WhatsApp. São autodeclarados pelo app, então servem para orientar,
nunca para decidir acesso. Selo informado há mais de 48 horas some.

### Inventário das máquinas

A partir do app 1.6.0, cada máquina Windows informa ao painel, 2 minutos depois de conectar e a cada 6 horas: sistema e build,
fabricante e modelo, processador, memória, discos (tamanho e espaço livre), placas de rede (com o endereço físico, o MAC) e os
programas instalados (até 400). Na lista de **Membros** aparece o botão **Inventário** (equipe; contas cliente não veem) e o selo
**disco quase cheio** quando um disco tem menos de 10% livre. É **autodeclarado**: serve para consulta e para o Wake-on-LAN, nunca
para decidir acesso. Um inventário com mais de 30 dias deixa de aparecer.

**Certificados digitais (app 1.12+).** O inventário traz também os certificados ICP-Brasil com chave privada dos repositórios
"Pessoal" do usuário e da máquina no Windows: só o nome do titular, o CNPJ/CPF, a data de vencimento e a impressão digital (o
certificado em si e a senha nunca saem da máquina). Eles aparecem numa tabela do **Inventário**, e a lista de **Membros** mostra o selo
**🔐 vence em N dias** a partir de 30 dias antes. Certificados guardados só como arquivo `.pfx` numa pasta (sem instalar no Windows)
não aparecem.

### Ligar uma máquina desligada (Wake-on-LAN)

Numa máquina **offline** cujo inventário já trouxe o MAC, o botão **Ligar** (equipe) pede a outra máquina **ligada** da mesma rede,
com o app 1.6.0 ou mais novo, que mande o "pacote mágico" na rede local. Cada app consulta o painel a cada minuto, e o pedido vale
3 minutos; a ação vai para a auditoria (`member_wake`). Para funcionar, a máquina a ligar precisa:

- estar no **cabo de rede** (pelo Wi-Fi quase nunca funciona) e na mesma rede local de outra máquina da loja que esteja ligada;
- ter o Wake-on-LAN ativado na BIOS/UEFI e na placa de rede (Gerenciador de Dispositivos > placa > Gerenciamento de energia >
  "Permitir que este dispositivo ative o computador"); em muitos PCs também é preciso desligar a "Inicialização rápida" do Windows.

O pedido de ligar chega a qualquer app que informe um IP de máquina online da rede, então quem souber o IP de uma máquina na VPN pode
ver o MAC de outra que alguém mandou ligar. O MAC não dá acesso a nada; é o mesmo que qualquer um na rede local da loja já vê.

### CPU, memória e tempo ligado

A partir do app 1.7.0, cada máquina Windows informa a cada 5 minutos o uso do processador (média dos últimos 5 minutos), da
memória e há quanto tempo o Windows está ligado. Na lista de **Membros**, a máquina online mostra um selo como
`CPU 12% · memória 48% · ligada há 3 dias`. Ele fica destacado com CPU ou memória a partir de 90% ou com a máquina ligada há
30 dias ou mais (reiniciar costuma resolver lentidão e atualizações pendentes). Número com mais de 15 minutos não aparece. É
**autodeclarado**: só exibição, nunca decide acesso.

### Qualidade da conexão por loja

O botão **Conexão**, acima da lista de membros, mostra para cada máquina da loja, nas últimas 24 horas, 7 ou 30 dias:
- um gráfico da **latência** até o servidor retransmissor mais próximo (ponto verde = conexão direta; laranja = **pelo relé** da VPS),
  com a latência típica (mediana) e a pior (95%);
- quanto do tempo as conexões passaram **pelo relé** (funciona, mas fica mais lento), e os selos **sem UDP** (a internet da loja bloqueia
  UDP e tudo passa pelo relé) e **NAT difícil** (o roteador muda a porta a cada destino);
- as **quedas** e o tempo offline, contados pelo próprio painel (os mesmos de Disponibilidade).

A latência e o relé vêm do app 1.13 ou mais novo, que roda `tailscale netcheck` a cada 15 minutos e manda junto com CPU e memória
(autodeclarado: só exibição). O painel guarda 31 dias. Contas cliente veem só as redes delas.

### Teste de velocidade da internet da loja

Em **Configurar** a rede, marque **Testar a velocidade da internet de madrugada**. Uma vez por dia, entre 2h e 5h (Brasília, num minuto
fixo para cada loja, para não testarem todas juntas), o painel pede a **uma** máquina da loja com o app 1.14 ou mais novo (a de menor IP
entre as ligadas) que meça a internet: ela baixa até 25 MB e envia 10 MB a um servidor público de teste (`speed.cloudflare.com`), com
limite de 30 segundos em cada sentido, e manda o resultado. Isso gasta uns 35 MB por dia da internet da loja (cerca de 1 GB por mês):
pense nisso em lojas com internet 4G limitada.

O resultado aparece no diálogo **Conexão** (seção Velocidade da internet), com download, upload e a máquina que mediu. Se o download
cair para **menos da metade do normal** da loja (mediana dos últimos 7 testes, com pelo menos 3), sai um aviso (Telegram, WhatsApp e
e-mail, nas redes marcadas com "Avisar"). O botão **Testar velocidade agora** (equipe) pede um teste fora do horário, mesmo com o teste
diário desligado; a máquina escolhida recebe o pedido em até 1 minuto. O painel guarda 90 dias. Autodeclarado: só exibe e avisa.

### Troca de internet da loja

O app consulta o painel a cada minuto pelo endereço público, e o painel (atrás do Caddy, com `TRUST_PROXY`, que o `docker-compose.yml`
já define) vê de qual IP público a consulta saiu. Quando esse endereço muda, por exemplo quando a loja cai para o 4G de reserva ou
volta para a fibra, sai um aviso (Telegram, WhatsApp e e-mail, nas redes marcadas com "Avisar", respeitando a pausa dos avisos). A
troca só vale depois de aparecer em duas consultas seguidas, e as máquinas da mesma loja que trocam juntas saem numa mensagem só.

Em **Conexão**, a parte **Internet da loja** mostra a internet atual de cada máquina e as trocas do período. Dê um nome a cada
internet (ex.: "Fibra", "4G") e o aviso passa a dizer "Fibra → 4G". No IPv6 conta o começo do endereço (o prefixo /64), porque o fim
muda sozinho. Não depende da versão do app. A máquina se identifica pelo IP da VPN que ela informa: serve para avisar, nunca decide acesso.

### Enviar arquivos para uma máquina

A partir do app 1.7.0, o técnico manda um arquivo direto pela VPN, sem passar pelo painel: no app, clique com o botão direito na
máquina (ou na bandeja, **Máquinas** > máquina) e escolha **Enviar arquivo...**. Na máquina que recebe:

- o recebimento fica **desligado** até alguém ligar em **Configurações > Receber arquivos do suporte pela VPN** (uma vez por
  máquina; o Windows pede administrador para liberar a porta TCP 41680 no firewall, só para a faixa da VPN e só para o RGConnect);
- o arquivo vai para **Documentos\Arquivos RGConnect**, nunca substitui outro (`nome (2).ext`) e aparece um aviso na bandeja;
- só aceita quem é de **outra rede** (a de suporte, ou uma rede ligada a esta no painel); máquinas da mesma loja não mandam
  arquivos umas para as outras. A VPN garante de qual máquina veio a conexão;
- o arquivo é conferido (SHA-256) antes de ganhar o nome final, fica marcado como "veio de fora" (o Windows avisa antes de abrir um
  programa recebido) e tem limite de 4 GB.

Se a ligação entre redes tiver **regras por porta**, a porta 41680 precisa estar na lista para quem chega por ela. A rede de suporte
alcança todas as portas.

**Arquivos com o servidor (VPS).** O servidor também pode receber o **Enviar arquivo...** do app e mandar arquivos para as máquinas,
desde que esteja na VPN (com o Tailscale) e você ligue o serviço uma vez:

```
sudo ./scripts/arquivos-configurar.sh suporte          # nome da rede (ou redes, separadas por vírgula) que pode mandar arquivos
rgconnect-arquivos redes                               # mostra em que rede o servidor está e as máquinas que ele enxerga
rgconnect-arquivos enviar /caminho/arquivo.zip caixa-01   # manda do servidor para uma máquina (nome ou IP 100.x)
sudo ./scripts/arquivos-configurar.sh --remover        # desliga
```

- O serviço `rgconnect-arquivos` escuta **só no IP da VPN** do servidor, na porta 41680 (nada fica aberto na internet; com o `ufw`
  ativo, a porta é liberada só na interface `tailscale0`), e só aceita máquinas das redes informadas.
- Os arquivos caem em `/opt/rgconnect/arquivos-recebidos` (só o root lê), com as mesmas regras do app: nunca substitui outro arquivo,
  confere o SHA-256 e recusa mais de 4 GB. Registro: `journalctl -u rgconnect-arquivos`.
- Para mandar do servidor para uma máquina, ela precisa do app 1.7.0 com o recebimento ligado e o servidor precisa estar numa rede
  diferente da dela (por exemplo, a de suporte). Para o técnico mandar para o servidor, a política precisa deixar o técnico alcançar
  o servidor: o mais simples é o servidor estar na rede de suporte.
- No app, o aviso de entrega cita a pasta do Windows (`Documentos\Arquivos RGConnect`) também quando o destino é o servidor; o arquivo
  está em `/opt/rgconnect/arquivos-recebidos`.

## Manutenção

```bash
cd /opt/rgconnect
sudo ./scripts/diagnostico.sh          # confere tudo e diz o que está errado
sudo docker compose ps                 # status
sudo docker compose logs -f panel      # logs do painel (também: headscale, caddy)
sudo ./scripts/backup.sh               # backup em backups/ (guarda 14 dias)
sudo ./scripts/restaurar.sh backups/rgconnect-AAAAMMDD-HHMMSS.tar.gz
sudo ./scripts/atualizar.sh            # faz backup, git pull, reinicia e confere; volta sozinho se não subir
```

Backup diário automático às 3h:

```bash
echo '0 3 * * * root /opt/rgconnect/scripts/backup.sh' | sudo tee /etc/cron.d/rgconnect-backup
```

O `diagnostico.sh` confere esse agendamento: falha se não há linha ativa do `backup.sh` no cron (`/etc/cron.d` ou o crontab do root),
se o serviço `cron` está parado ou se o último backup local tem mais de 36 horas. Também confere o agendamento do heartbeat (quando
`HEARTBEAT_URL` está preenchido) e se os avisos pelo Telegram ou pelo WhatsApp estão configurados por inteiro.

**Guarde os backups fora do VPS.** Eles contêm as chaves do servidor: sem elas, todas as máquinas
precisariam entrar de novo.

### Backup externo (recomendado)

O backup diário pode ser copiado automaticamente para fora do VPS (Google Drive, Backblaze B2, OneDrive, S3 etc., tudo
que o [rclone](https://rclone.org) suporta). O arquivo é **criptografado com [age](https://github.com/FiloSottile/age)
antes de sair do VPS**, porque contém as chaves do servidor.

```bash
sudo ./scripts/backup-configurar.sh
```

O assistente instala `age` e `rclone` se faltarem, ajuda a criar o destino do rclone, gera a chave de criptografia e
faz um teste de envio. Detalhes importantes:

- **A chave privada é mostrada uma única vez e apagada do VPS.** No `.env` fica só a chave pública (`BACKUP_AGE_RECIPIENT`).
  Guarde a chave privada no seu gerenciador de senhas e em outro lugar seguro, **fora** do VPS e fora do destino dos backups.
  Se você perdê-la, os backups externos não abrem mais.
- Sem chave pública configurada, o envio **recusa** subir o backup (nunca vai em texto claro).
- Depois de cada `./scripts/backup.sh` (inclusive o cron das 3h e o `atualizar.sh`), o arquivo vai para o destino e é
  conferido pelo tamanho. Os antigos são apagados do destino depois de `BACKUP_REMOTE_KEEP_DAYS` dias (padrão 30), só depois
  de um envio confirmado.
- Se o envio falhar, o backup local continua valendo e, com o Telegram configurado, você recebe um aviso.
- O `./scripts/diagnostico.sh` avisa se o último envio externo tem mais de 2 dias, ou se o backup externo não está configurado.

**Verificar que o backup externo abre.** Um backup que ninguém testou é uma esperança. O `backup-verificar.sh` não toca nos dados
do VPS: baixa o backup para uma pasta temporária, confere e apaga.

```bash
sudo ./scripts/backup-verificar.sh --sem-chave   # rápido (pode ir no cron): o mais recente existe, é recente, tem tamanho
                                                  # plausível e é um arquivo age. NÃO abre o arquivo.
sudo ./scripts/backup-verificar.sh               # completo, uma vez por mês: baixa, abre e confere o conteúdo
```

O modo completo pede a chave privada: **cole-a no terminal** (ela não é gravada em disco) e aperte Ctrl+D. Ele confere que o
arquivo abre, que o conteúdo não está corrompido, que tem o `.env`, o banco e a chave do Headscale e o banco do painel, que os
dois bancos SQLite estão íntegros (`PRAGMA integrity_check`) e que o `.env` tem as chaves essenciais (sem mostrar nenhum valor).
O `diagnostico.sh` avisa se faz mais de 45 dias que o backup externo não é verificado por inteiro. O modo rápido não detecta
um arquivo corrompido por dentro (só o completo detecta); por isso existem os dois.

**Restaurar de um backup externo** (por exemplo num VPS novo, depois de instalar com `./install.sh`):

```bash
rclone copy nuvem:rgconnect-backups/rgconnect-AAAAMMDD-HHMMSS.tar.gz.age .
# coloque a chave privada num arquivo (ex.: chave.txt) e restaure:
AGE_IDENTITY=chave.txt sudo -E ./scripts/restaurar.sh rgconnect-AAAAMMDD-HHMMSS.tar.gz.age
```

### Monitoramento externo: avisa quando o VPS inteiro cai

Todos os avisos do Telegram partem do próprio painel: se o VPS desligar ou perder a rede, ninguém avisa nada. Um serviço
externo de *heartbeat* (por exemplo [healthchecks.io](https://healthchecks.io) ou o *push monitor* do Uptime Kuma) resolve:
o VPS "bate" no endereço dele a cada 5 minutos, e quando as batidas param o serviço alerta você (Telegram, e-mail etc.).

```bash
sudo ./scripts/monitor-configurar.sh
```

No serviço, crie **dois checks** e copie o endereço de aviso (ping) de cada um:

| Check | Período | Tolerância | Variável no `.env` |
|---|---|---|---|
| VPS e painel | 5 minutos | 10 minutos | `HEARTBEAT_URL` |
| Backup diário | 1 dia | 6 horas | `BACKUP_HEARTBEAT_URL` |

- O `heartbeat.sh` só avisa "tudo bem" quando **tudo** passa: Headscale e painel saudáveis no Docker, o painel respondendo por HTTPS
  no endereço público (Caddy, certificado e painel juntos) e disco abaixo de 90% (`HEARTBEAT_DISK_MAX_PERCENT`). Se algo falha, ele
  fica em silêncio (e avisa `HEARTBEAT_FAIL_URL`, se você informar um), e o serviço alerta.
- O `backup.sh` avisa `BACKUP_HEARTBEAT_URL` só quando o backup (e o envio externo, se houver) deu certo. Se o backup parar de
  rodar ou de chegar à nuvem, o alerta vem do serviço.
- O assistente também agenda o heartbeat (a cada 5 minutos) e, se faltar, o backup diário das 3h, em `/etc/cron.d/`, e faz um teste real.
- O endereço de aviso costuma carregar um token: os scripts nunca o mostram na saída nem nos erros. Trate-o como senha.
- Se o VPS não alcança o próprio endereço público (alguns provedores bloqueiam), ponha `HEARTBEAT_CHECK_PUBLIC=0` no `.env`.

### Saúde do servidor no painel

**Administração > Saúde do servidor** (só administradores) mostra, sem ninguém entrar no VPS:

- **Headscale:** no ar e a versão.
- **Backup:** quando foi o último e se a cópia externa saiu. Fica vermelho se o backup diário parou (mais de 30 horas) ou se o envio
  externo falhou, e amarelo sem cópia fora do VPS.
- **Monitoramento:** a última conferência do `heartbeat.sh` e o que falhou. Fica vermelho se ele parou de rodar (mais de 20 minutos).
- **Disco:** uso da pasta de dados (amarelo a partir de 80%, vermelho a partir de 90%).
- **Certificados** dos endereços HTTPS do painel e do servidor de controle: vermelho com menos de 7 dias ou se o navegador não confia,
  amarelo com menos de 20. Se o VPS não alcança o próprio endereço, aparece "não deu para conferir daqui", sem alarme.
- **Banco do painel** e **versões** (painel, Node e o app Windows publicado).

O painel não enxerga o cron do VPS: o backup e o monitoramento chegam pelos arquivos `backup-status.json` e `heartbeat-status.json`
que o `backup.sh` e o `heartbeat.sh` gravam em `data/panel/` (sem segredo nenhum). Quando algo está vermelho, o menu **Administração**
fica vermelho assim que o administrador entra.

**Aviso sem abrir o painel.** Com o Telegram, o WhatsApp ou o e-mail ligado, o painel confere tudo isso sozinho a cada 15 minutos e
avisa quando um item fica vermelho (e quando um certificado fica amarelo: o Caddy já devia ter renovado). Para não avisar de um tropeço,
como o Headscale reiniciando durante o `atualizar.sh`, o problema precisa aparecer em duas conferências seguidas (15 a 30 minutos).
Enquanto continuar, lembra uma vez por dia; quando resolver, manda "voltou ao normal". O WhatsApp e o e-mail recebem esse aviso por
padrão. Ele não substitui o heartbeat: se o VPS inteiro cair, o painel cai junto e quem avisa é o serviço de monitoramento externo.

### Trocar a versão do Headscale

Edite `HEADSCALE_VERSION` no `.env`, leia as [notas de versão](https://github.com/juanfont/headscale/releases)
e rode `sudo ./scripts/atualizar.sh`. O Headscale exige atualizar uma versão menor de cada vez (0.29 para 0.30, depois 0.31).

### Outros sites no mesmo VPS

O Caddy do RGConnect ocupa as portas 80 e 443. Para publicar outro serviço (por exemplo o MCP do price_watch),
crie um arquivo em `caddy/sites/` (veja o exemplo lá) e rode `sudo docker compose restart caddy`.

## Segurança

- Senhas das redes guardadas com hash `scrypt`; login do painel com limite de tentativas e 2FA opcional.
- Sessões com cookie `HttpOnly`, `Secure` e `SameSite=Strict`, mais cabeçalho anti CSRF.
- Chaves de entrada geradas pelo painel são de **uso único** e valem **30 minutos**.
- Registro de atividades no painel: logins, entradas, tentativas recusadas, alterações.
- As chaves privadas WireGuard são geradas em cada máquina e nunca passam pelo servidor.
- O Headscale não fica exposto diretamente: só o Caddy publica portas web.

## Estrutura do projeto

```
docker-compose.yml        Headscale + painel + Caddy
install.sh                instalador
headscale/config.yaml     configuração do Headscale
caddy/Caddyfile           HTTPS e proxy reverso
panel/                    painel (Node.js 22, Express, SQLite embutido)
  src/                    servidor e integração com a API do Headscale
  public/                 páginas do painel e de entrada
  clients/windows/        script PowerShell (/entrar.ps1) e RGConnect.exe (/download/RGConnect.exe)
  clients/linux/          script de entrada para Linux (servido em /entrar.sh)
  test/                   testes automatizados (npm test)
scripts/                  backup (local e externo), restauração, monitoramento, atualização, diagnóstico e 2FA
docs/                     guia de operação, ensaio da restauração e roteiro de teste no Windows
windows-app/              código do app de bandeja para Windows (C#, .NET Framework 4.8)
```

## Desenvolvimento

```bash
cd panel
npm install
npm test
```

Os testes usam um Headscale simulado em memória e cobrem login, 2FA, criação de redes, entrada por senha
e por convite, limite de membros, isolamento da política, remoção de máquinas e geração dos scripts.

**Teste das telas no navegador.** `npm run test:ui` abre o painel no Chromium (Playwright) como administrador, técnico e
cliente, em desktop e celular, claro e escuro, e abre cada diálogo do cabeçalho, da rede e de uma máquina. Falha com erro de
JavaScript, resposta 5xx, rolagem lateral, diálogo maior que a tela ou conteúdo passando da largura do diálogo. As capturas
ficam em `panel/test/ui/capturas/`. Precisa do pacote `playwright` e do Chromium (`npm i --no-save playwright@1.63.0 &&
npx playwright install chromium`); o job `test` do CI instala os dois e guarda as capturas quando falha.

**Testes de integração com o Headscale de verdade.** Como os testes acima usam um Headscale simulado, o workflow
`.github/workflows/integration.yml` sobe o Headscale real (a versão de `HEADSCALE_VERSION` no `.env.example`, com a configuração de
`headscale/config.yaml` e o sistema de arquivos somente leitura de produção) e roda o cliente e o serviço do painel contra ele:
usuários, chaves de pré-autenticação (criar, listar mascaradas, expirar), a política de acesso que o painel gera (inclusive rotas 4via6),
rede de suporte, entrada por senha e por convite, chaves em massa e remoção de rede. Para testar uma versão nova do Headscale **antes**
de trocá-la, rode o workflow manualmente (*Actions > Integração (Headscale real) > Run workflow*) informando a versão. Localmente:

```bash
cd panel && HEADSCALE_URL=http://127.0.0.1:8080 HEADSCALE_API_KEY=... npm run test:integration
```

Limite: não há máquinas reais (exigiria o cliente Tailscale), então o que depende de nós de verdade (online, último contato, renomear,
remover, rotas anunciadas) continua coberto só pelo simulador.

## Próximos passos possíveis

- Assinatura digital do RGConnect.exe, para o Windows não mostrar o aviso do SmartScreen.

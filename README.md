# RGConnect

Rede privada virtual no estilo do Hamachi, hospedada no seu próprio VPS.

Computadores em lugares diferentes (lojas, clientes, sua casa) entram em uma **rede** com nome e senha
e passam a se enxergar como se estivessem na mesma rede local. Cada máquina recebe um IP fixo
(faixa `100.64.x.x`) e um nome, por exemplo `caixa01.rgconnect.internal`.

Pensado para **suporte e acesso remoto**: acessar PCs de clientes por RDP, VNC ou AnyDesk direto,
conectar no PostgreSQL de uma loja, abrir pastas compartilhadas etc.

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

### Autenticação em dois fatores (recomendado)

```bash
sudo ./scripts/gerar-totp.sh      # mostra o segredo e o QR code
sudo docker compose up -d panel
```

Cadastre o segredo no Google Authenticator, Microsoft Authenticator ou similar. A partir daí o login pede o código.

## Uso no dia a dia

### 1. Criar uma rede

No painel, clique em **+ Nova rede**:

- **Nome técnico**: o que o usuário digita para entrar (ex.: `loja-centro`). Não muda depois.
- **Senha da rede**: como no Hamachi.
- **Limite de membros** e **Aceitando novos membros**: controlam quem ainda pode entrar.
- **Rede de suporte**: marque só na rede dos técnicos.

Sugestão: crie uma rede `suporte` (de suporte) para as suas máquinas e uma rede para cada cliente ou loja.

### 2. Colocar uma máquina Windows na rede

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

### Convites e chaves

- **Convite**: link com validade (1 hora a 30 dias) e número de usos. Dispensa a senha da rede.
- **Chave para instalação em massa**: chave do Headscale para scripts e servidores, opcionalmente reutilizável.
  Quem tiver a chave entra na rede, então trate como senha.

### Remover uma máquina

No painel, **Remover**. Ela perde o acesso na hora. Para voltar, precisa entrar de novo.

## Manutenção

```bash
cd /opt/rgconnect
sudo docker compose ps                 # status
sudo docker compose logs -f panel      # logs do painel (também: headscale, caddy)
sudo ./scripts/backup.sh               # backup em backups/ (guarda 14 dias)
sudo ./scripts/restaurar.sh backups/rgconnect-AAAAMMDD-HHMMSS.tar.gz
sudo ./scripts/atualizar.sh            # faz backup, git pull e reinicia
```

Backup diário automático às 3h:

```bash
echo '0 3 * * * root /opt/rgconnect/scripts/backup.sh' | sudo tee /etc/cron.d/rgconnect-backup
```

**Guarde os backups fora do VPS.** Eles contêm as chaves do servidor: sem elas, todas as máquinas
precisariam entrar de novo.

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
scripts/                  backup, restauração, atualização e 2FA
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

## Próximos passos possíveis

- Aprovação manual de novos membros.
- Rotas de sub-rede (acessar a rede local inteira de uma loja através de uma máquina dela).

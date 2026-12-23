# Guia de operação do RGConnect

Para quem opera o servidor, principalmente **numa emergência, meses depois, sem lembrar de nada**. O [README](../README.md) explica
o que cada peça faz; aqui está o que fazer. Todos os comandos rodam **no VPS**, na pasta `/opt/rgconnect`:

```bash
cd /opt/rgconnect
```

## Se acontecer isto, vá para

| Situação | Seção |
|---|---|
| O painel ou a VPN parou, ou o monitoramento alertou | [A. Algo parou](#a-algo-parou) |
| O VPS morreu, foi apagado ou preciso trocar de servidor | [B. Restaurar num VPS novo](#b-restaurar-num-vps-novo) |
| Perdi a chave privada do backup | [C. Perdi a chave do backup](#c-perdi-a-chave-privada-do-backup) |
| Perdi a senha ou o 2FA do administrador (dono) | [D. Perdi o acesso de administrador](#d-perdi-o-acesso-de-administrador) |
| Um técnico perdeu a senha ou o celular | [E. Conta de técnico](#e-conta-de-técnico) |
| Uma chave, convite ou senha de rede vazou; máquina suspeita | [F. Vazamento ou máquina suspeita](#f-vazamento-ou-máquina-suspeita) |
| Os avisos do Telegram pararam | [G. Telegram](#g-telegram) |
| Quero atualizar o servidor | [Atualizar com segurança](#atualizar-com-segurança) |
| Quero usar um domínio próprio, ou vou trocar o IP do servidor | [Domínio próprio e troca de IP](#domínio-próprio-e-troca-de-ip) |

---

## Configuração inicial (uma vez, nesta ordem)

1. `sudo ./install.sh` (README, "Instalação no VPS"). **Prefira informar um domínio próprio** quando ele perguntar (crie antes os dois registros A: veja [Domínio próprio e troca de IP](#domínio-próprio-e-troca-de-ip)); dá para fazer depois com `sudo ./scripts/dominio-configurar.sh`.
2. **2FA do dono:** `sudo ./scripts/gerar-totp.sh`, cadastre no aplicativo autenticador e `sudo docker compose up -d panel`.
3. Crie as redes no painel e uma conta para cada pessoa que opera o sistema (**Usuários**), **inclusive uma conta de administrador para você**,
   marcando **Exigir código do aplicativo autenticador (2FA)**: o painel mostra o **QR code na tela** (gerado no seu navegador, sem passar por nenhum serviço de fora);
   aponte o aplicativo do celular para ele. Assim o 2FA do dia a dia é configurado **sem acesso ao VPS**. A conta do **dono** (a do `.env`) fica como conta de
   emergência: use-a só para criar as outras e quando o resto não funcionar. O 2FA do dono só se configura pelo terminal (passo 2).
4. **Backup externo:** `sudo ./scripts/backup-configurar.sh`. A chave privada aparece **uma única vez**: guarde-a (veja [O que guardar fora do VPS](#o-que-guardar-fora-do-vps)).
5. **Monitoramento:** crie dois checks num serviço de heartbeat (healthchecks.io, Uptime Kuma...): *VPS e painel* (período 5 min, tolerância 10) e
   *Backup diário* (período 1 dia, tolerância 6 h). Depois `sudo ./scripts/monitor-configurar.sh`.
6. **Prove que o backup abre:** `sudo ./scripts/backup-verificar.sh` (cole a chave privada quando pedir) e, em seguida, o [ensaio de restauração](ENSAIO-RESTAURACAO.md): `sudo ./scripts/backup-ensaio.sh`.
7. Telegram (opcional): README, seção 6. Para aprovar pedidos pelos botões e consultar com `/offline`, `/ajuda` e `/status`, `TELEGRAM_APPROVER_IDS`. WhatsApp (opcional): README, seção 7.
8. No GitHub (Settings > Branches): proteger a `main`, exigindo os checks `test`, `build`, `exe-confere`, `scripts` e `headscale-real`.
9. `sudo ./scripts/diagnostico.sh` e confira que não há `FALHA`.

## Rotina

| Quando | O que fazer |
|---|---|
| Toda semana | Abrir os PRs do Dependabot (segundas-feiras). Se os checks estão verdes, mergear; depois [atualizar](#atualizar-com-segurança). |
| Todo mês | `sudo ./scripts/backup-verificar.sh` (modo completo). O `diagnostico.sh` avisa se faz mais de 45 dias. |
| Se chegar "Servidor RGConnect precisa de atenção" (Telegram, WhatsApp ou e-mail), ou ao abrir o painel | O aviso diz o item e o que fazer. Se o menu **Administração** ficar vermelho, abra **Administração > Saúde do servidor**: diz o que está errado (backup parado, monitoramento parado ou falhando, disco cheio, Headscale fora do ar, certificado perto de vencer) e o que fazer. |
| Todo mês | `sudo ./scripts/diagnostico.sh` e ler tudo que não for `OK`. |
| A cada 3 meses | **Ensaio de restauração:** `sudo ./scripts/backup-ensaio.sh` sobe uma cópia isolada a partir do backup e confere que funciona (seguro no VPS de produção). Guia completo, com o ensaio num servidor descartável: [ENSAIO-RESTAURACAO.md](ENSAIO-RESTAURACAO.md). |
| De vez em quando | Em **Membros > Limpar antigas**, remover máquinas que não voltam. Conferir o **Registro de atividades** (filtrar por `login_failed` e `telegram_denied`). |
| Se o serviço de heartbeat alertar | Seção [A](#a-algo-parou). |

---

## A. Algo parou

1. **Ver o estado:** `sudo ./scripts/diagnostico.sh` (cole a saída inteira ao pedir ajuda).
2. **Containers:** `sudo docker compose ps`. Cada um precisa estar `running`; `headscale` e `panel` também `healthy`.
3. **Logs:** `sudo docker compose logs --tail=100 panel` (ou `headscale`, `caddy`).
4. **Reiniciar um serviço:** `sudo docker compose restart panel` (ou `headscale`, `caddy`). Tudo de uma vez: `sudo docker compose up -d`.
5. **Disco cheio** (`df -h`): o heartbeat falha acima de 90%. Veja `du -sh backups data/*`; os backups locais antigos saem sozinhos
   depois de 14 dias; `sudo docker system prune -f` remove imagens e contêineres parados (não toca nos dados em `data/`).
6. **Certificado ou HTTPS fora:** `sudo docker compose logs --tail=100 caddy`; confira que as portas 80 e 443 estão liberadas no `ufw` **e** no firewall do provedor.

**O que esperar das máquinas enquanto algo está fora:**
- Só o **painel** caiu: a VPN entre as máquinas já conectadas não depende dele. Não dá para criar redes, aprovar pedidos nem entrar por convite.
- O **Headscale** caiu: máquinas já conectadas diretamente tendem a continuar; as que passam pelo servidor de retransmissão (DERP, que fica **dentro** do Headscale) caem, e ninguém novo entra.
- O **VPS** caiu: o monitoramento externo avisa. Veja a seção B se ele não voltar.

---

## B. Restaurar num VPS novo

> **Ensaie antes de precisar.** [ENSAIO-RESTAURACAO.md](ENSAIO-RESTAURACAO.md) tem o roteiro para fazer este mesmo procedimento num servidor descartável e medir quanto leva, e um script (`backup-ensaio.sh`) que prova, em minutos, que o backup restaura um sistema que funciona.

O backup tem `.env`, o banco e as chaves do Headscale e o banco do painel. **Não** tem os certificados do Caddy (são emitidos de novo, sozinhos),
**nem a configuração do rclone** (`~/.config/rclone/rclone.conf`, tem credenciais da nuvem) e **nem os agendamentos** (`/etc/cron.d`).

**Antes de começar:** o que decide se as máquinas reconectam sozinhas é o **endereço do servidor de controle**, que elas guardam.
- **Com domínio próprio** (`HS_HOST` é `hs.seudominio...`): aponte os registros A do domínio para o IP do servidor novo e ponha o IP novo em `PUBLIC_IP` no `.env`.
  **As máquinas reconectam sozinhas**, sem mexer em nenhuma delas.
- **Com sslip.io** (`HS_HOST` termina em `.sslip.io`) **e o mesmo IP** (o provedor reatribuiu): tudo volta sozinho.
- **Com sslip.io e IP diferente:** o endereço (`hs.<IP>.sslip.io`) muda, e **cada máquina precisa sair da rede e entrar de novo** (app: Rede > Sair da rede, depois entrar).
  Foi para evitar isso que existe o [domínio próprio](#domínio-próprio-e-troca-de-ip).

**Passos:**

1. Servidor Linux novo (Ubuntu 22.04+ ou Debian 12+), portas liberadas (README).
2. `sudo git clone https://github.com/diasguerreirorogerio/RGConnect.git /opt/rgconnect && cd /opt/rgconnect`
3. `sudo ./install.sh` (instala o Docker, pergunta IP, e-mail e uma senha, cria um `.env` temporário e sobe tudo). O que vem a seguir **substitui** esse `.env` e os dados.
4. Instale as ferramentas: `sudo apt install -y age rclone`.
5. Recupere o backup mais recente:
   - **Da nuvem:** `rclone config` (recrie o destino **com o mesmo nome de antes**) e use o seu `BACKUP_REMOTE` (o padrão do assistente é `nuvem:rgconnect-backups`):
     `rclone lsf nuvem:rgconnect-backups | sort | tail -n1` mostra o mais recente; `rclone copy nuvem:rgconnect-backups/ARQUIVO.tar.gz.age .`
   - **De um backup local que você guardou:** copie o `.tar.gz` para a pasta `backups/`.
6. Coloque a chave privada num arquivo temporário (`chave.txt`) e restaure:
   ```bash
   AGE_IDENTITY=chave.txt sudo -E ./scripts/restaurar.sh ARQUIVO.tar.gz.age     # backup externo (.age)
   sudo ./scripts/restaurar.sh backups/rgconnect-AAAAMMDD-HHMMSS.tar.gz         # backup local
   shred -u chave.txt                                                           # apague a chave do VPS
   ```
   O script move `data/` para `data.antes-restauracao-<hora>` (não apaga nada) e sobe os serviços de novo.
7. Se o IP mudou, ajuste `PUBLIC_IP` no `.env` (e, se usa sslip.io, também `HS_HOST` e `VPN_HOST`) e rode `sudo docker compose up -d`. Com domínio próprio, falta só apontar os registros A para o IP novo.
8. Refaça os agendamentos e o destino do backup: `sudo ./scripts/monitor-configurar.sh` (Enter nas perguntas mantém as URLs do `.env`) e, se faltar o rclone, `rclone config`.
9. `sudo ./scripts/diagnostico.sh` e abra o painel. Em **Redes**, as máquinas devem aparecer.
10. Rode `sudo ./scripts/backup.sh` e depois `sudo ./scripts/backup-verificar.sh --sem-chave` para ver o backup novo chegar à nuvem.

---

## C. Perdi a chave privada do backup

Sem ela, os backups **externos** não abrem (de propósito: quem invadir a nuvem também não abre). Os backups **locais** (`backups/`, em texto não criptografado dentro do VPS) continuam valendo.

1. Gere uma chave nova: `sudo ./scripts/backup-configurar.sh`, responda **N** a "Você já tem uma chave pública" e **guarde a nova chave privada** na hora.
2. Mande um backup novo: `sudo ./scripts/backup.sh`. Confirme com `sudo ./scripts/backup-verificar.sh`.
3. Os backups externos antigos ficam ilegíveis: apague-os da nuvem quando o novo estiver verificado.

Até o passo 2 terminar, **o VPS é o único lugar com seus dados**. Faça isso no mesmo dia.

---

## D. Perdi o acesso de administrador

O **dono** é definido no `.env` (`ADMIN_USER`, `ADMIN_PASSWORD`, `ADMIN_TOTP_SECRET`).

- **Esqueci a senha:** edite `ADMIN_PASSWORD` no `.env` (entre aspas simples, sem aspas simples dentro) e `sudo docker compose up -d panel`.
- **Perdi o celular do 2FA (qualquer conta com 2FA, inclusive o dono) e tenho um código de recuperação:** na tela de entrada, informe usuário e senha e,
  no campo do código, um dos códigos de recuperação (ex.: `ABCDE-FGHIJ`) no lugar dos 6 números. Cada código vale **uma vez**. Depois de entrar, abra
  **Códigos de recuperação**, gere novos e (se o celular foi perdido) redefina o 2FA. Ver "Códigos de recuperação" abaixo.
- **Perdi o celular do 2FA e não tenho código:** para uma conta de técnico ou de outro administrador, quem é administrador usa **Usuários > Redefinir 2FA**.
  Para o **dono** (o do `.env`), é pelo servidor: deixe `ADMIN_TOTP_SECRET=` vazio, `sudo docker compose up -d panel`, entre só com a senha e gere outro com
  `sudo ./scripts/gerar-totp.sh` (depois `sudo docker compose up -d panel`).
- **Suspeito que a senha do dono vazou:** troque `ADMIN_PASSWORD` **e** derrube todas as sessões abertas (a sessão do dono vale 12 horas e a troca de senha sozinha não a encerra):
  ```bash
  sudo sed -i "s|^SESSION_SECRET=.*|SESSION_SECRET=$(openssl rand -hex 32)|" .env
  sudo docker compose up -d panel
  ```
  Mudar o `SESSION_SECRET` invalida todas as sessões de todas as contas (todos precisam entrar de novo).

### Códigos de recuperação do 2FA

Cada conta com 2FA pode gerar **10 códigos de uso único** em **Códigos de recuperação** (no menu com o seu usuário, no topo do painel; pede a senha atual). Eles aparecem **uma só vez**:
imprima ou guarde num gerenciador de senhas, **fora do computador e do VPS** (quem tem o VPS não precisa de código nenhum, mas quem perde o celular precisa).

- Gerar de novo **invalida os anteriores**. Redefinir ou tirar o 2FA da conta também apaga os códigos.
- O painel avisa no topo quando a conta tem 2FA mas **nenhum código**, e quando restam 2 ou menos. A lista de **Usuários** mostra quantos cada conta ainda tem.
- **Cada uso aparece no Registro de atividades** ("Login com código de recuperação") e **vai para o Telegram**, com quantos restam. Se não foi a própria pessoa,
  troque a senha e o 2FA da conta e a `SESSION_SECRET` (seção acima).
- Só o hash fica no banco, então o painel não consegue mostrar os códigos de novo (nem o backup os revela). Perdeu o papel: gere novos.
- Um código sozinho **não entra**: continua sendo preciso a senha da conta.

## E. Conta de técnico

Um administrador, em **Usuários**: **Nova senha** (derruba as sessões abertas dessa conta), **Redefinir 2FA** (idem), **Desativar** (derruba na hora) ou **Remover**.
Ninguém desativa, rebaixa nem remove a **própria** conta por ali (evita se trancar por engano): peça a outro administrador, ou use o dono. Trocar a própria senha é permitido (a sessão atual continua).

## F. Vazamento ou máquina suspeita

| O que vazou | O que fazer |
|---|---|
| Chave para instalação em massa | **Convites > Chaves para instalação em massa ativas > Revogar**. Vale na hora. Máquinas que já entraram continuam: confira **Membros** e remova as que não reconhece. |
| Link de convite | **Convites > Cancelar**. |
| Senha de uma rede | **Configurar** a rede e defina outra. Ligue **Exigir minha aprovação**, se não estiver ligado. Máquinas já dentro continuam. |
| Computador perdido ou roubado | **Membros > Revogar chave** (só administradores): só a chave dele expira, as outras máquinas não mudam. Depois troque a senha da rede. |
| Acesso de suporte que ficou aberto | **Membros > Encerrar acesso** (máquinas temporárias). Para as próximas vezes, use convite com **Acesso temporário**. |
| Uma máquina suspeita | **Membros > Remover** (perde o acesso na hora). Depois troque a senha da rede e olhe o **Registro de atividades** (filtre pelo nome da máquina, pelo IP e pelo período). |
| Token do bot do Telegram | No @BotFather, revogue o token, atualize `TELEGRAM_BOT_TOKEN` no `.env` e `sudo docker compose up -d panel`. |
| Endereço de aviso do monitoramento (heartbeat) | Gere outro no serviço, atualize `HEARTBEAT_URL` / `BACKUP_HEARTBEAT_URL` no `.env`. |
| Chave privada do backup | Gere uma nova (seção C) e **apague os backups externos antigos**, que a chave vazada ainda abre. |

## G. Telegram

1. Painel: botão **Avisos enviados** (ganha um ⚠ quando a última tentativa falhou) mostra os últimos avisos e **o motivo** de cada falha (`HTTP 401: Unauthorized` = token errado ou revogado; `HTTP 403`/`chat not found` = chat id errado ou o bot foi bloqueado ou removido do grupo). Depois, o botão **Testar aviso**. Se recusar, veja também `sudo docker compose logs --tail=50 panel`.
2. Confira `TELEGRAM_BOT_TOKEN` e `TELEGRAM_CHAT_ID` no `.env`.
3. Botões de aprovar/recusar não respondem: o bot não pode ter um webhook ativo em outro lugar (o painel consulta com `getUpdates`). O log avisa "outro programa ou um webhook já recebe as atualizações".
4. Depois de mudar o `.env`: `sudo docker compose up -d panel`.
5. WhatsApp: em **Avisos enviados**, as linhas com `[WhatsApp]` mostram o motivo da falha. Confira `WHATSAPP_PROVIDER`, `WHATSAPP_PHONE` (DDI + DDD) e `WHATSAPP_API_KEY` no `.env` (na Evolution API, também `WHATSAPP_API_URL`, `WHATSAPP_INSTANCE` e se a instância está conectada). O `diagnostico.sh` aponta o que está faltando.

---

## Ligar redes (técnico com poucos clientes, ou uma rede que precisa ver outra)

Abra a rede, cartão **Ligações com outras redes**, **Ligar a outra rede**. Escolha quem inicia conexões:
só uma das redes ou as duas. A política do Headscale é atualizada na hora.

- Para o técnico que atende só alguns clientes: crie uma rede para ele e ligue-a, num sentido, a cada cliente.
  Não marque essa rede como suporte (suporte alcança todas).
- Para uma máquina (a VPS, por exemplo) **não aparecer** na outra rede: numa ligação de um sentido, escolha "Só as que eu escolher"
  e marque as máquinas que precisam alcançar a outra rede. Máquina nova da rede de origem não entra sozinha: edite
  removendo e criando a ligação de novo. Se a máquina escolhida sair da rede, a ligação deixa de liberar qualquer acesso.
- As máquinas ligadas aparecem umas para as outras, com nome e IP. A conexão só pode ser iniciada no
  sentido liberado, mas a lista de máquinas é vista dos dois lados. Isso é do Tailscale e não dá para esconder.
- Para desfazer: **Remover** na linha da ligação. A rede volta ao isolamento.
- Tudo fica no registro de atividades (`link_create`, `link_delete`) e vai para o Telegram.
- Para ver **tudo de uma vez**, use **Administração > Mapa de acesso** (no topo): frases e uma tabela com quem inicia conexões para quem, incluindo a rede de suporte e as ligações só de algumas máquinas. Mostra o que está valendo na política do servidor. Vale abrir antes e depois de mexer em ligações, e sempre que alguém perguntar "essa máquina enxerga aquela?".

## Saúde das máquinas (selos na lista de membros)

O app Windows (1.3.0 ou mais novo) confere a própria máquina a cada hora (**Ferramentas > Verificar esta máquina**) e informa ao painel um resumo.
Na lista de membros de cada rede aparecem selos como **⚠ usa o servidor antigo**, **⚠ nomes não resolvem** ou **⚠ RDP bloqueado no firewall**
(passe o mouse para ver o que fazer), e um aviso acima da lista com as máquinas afetadas.

- **Serve de pista, não de prova:** quem informa é a própria máquina. Não decide acesso a nada.
- Só aparece para máquinas com o app aberto e atualizado, e some se a máquina ficar mais de 48 h sem informar.
- Depois de trocar de domínio, **"usa o servidor antigo"** lista quem ainda não saiu e entrou na rede de novo. Quando nenhuma máquina tiver esse selo,
  dá para apagar os endereços antigos com segurança.
- "RDP desligado" é só informação (aparece em cinza): só importa para máquinas que precisam receber acesso remoto.

## Celular

**Dar acesso a um celular:** mande o link `https://seu-painel/celular` (ou, para dispensar a senha, o link da tela de convites: **Celular**). A pessoa instala o app oficial do Tailscale, troca o servidor do app pelo endereço mostrado na página e cola o código que o app abrir no navegador.
O painel registra o celular na rede escolhida. Quem usa convite entra sem aprovação; quem usa nome e senha de uma rede **com aprovação** fica pendente, e você aprova em **Pedidos de entrada** (ou pelo Telegram), como com qualquer máquina.

- O celular aparece em **Membros** com o nome que o próprio aparelho deu. Para tirar: **Remover**, como qualquer máquina (e a pessoa pode sair no app).
- O código do celular **vale poucos minutos**. Se a aprovação demorar, a pessoa abre o app, tenta entrar de novo e usa o código novo.
- Cada entrada vai para o **Registro de atividades** (`join`, com `origem: celular`) e para o aviso de "máquina nova" do Telegram. O código nunca é gravado.
- Erros de senha pelo celular contam no **mesmo limite** da rede (10 erros travam por 15 minutos), junto com a entrada comum.
- O app do celular só fala com a rede: não há "app RGConnect" no celular, então não aparecem os selos de saúde nem o botão de migração do servidor (para mover um celular para outro servidor, saia da rede e entre de novo).

**Painel instalável (PWA):** no celular, abra `/admin` e use **Instalar app** (Chrome e Edge) ou, no iPhone (Safari), **Compartilhar > Adicionar à Tela de Início**. O painel não guarda nada no aparelho: sem conexão, só mostra "Sem conexão".

## Atualizar com segurança

```bash
cd /opt/rgconnect && sudo ./scripts/atualizar.sh
```
O script faz um backup, `git pull`, baixa as imagens e reinicia. Depois **espera até 3 minutos** o painel e o Headscale ficarem
saudáveis e termina com `OK: painel e Headscale no ar e saudáveis.`. Se a versão nova não subir, ele mostra o estado e o log de
cada contêiner, **volta sozinho para a versão anterior do código** e sobe de novo (o banco muda só de forma aditiva, então a
versão anterior abre o banco novo). Nesse caso ele termina com erro: mande a saída para quem cuida do RGConnect.
Depois rode `sudo ./scripts/diagnostico.sh`.

- **Versão nova do Headscale:** o README exige subir **uma versão menor por vez** (0.29 para 0.30, depois 0.31) e ler as notas de versão.
  **Antes** de trocar `HEADSCALE_VERSION` no `.env`, rode no GitHub *Actions > Integração (Headscale real) > Run workflow* informando a versão nova:
  ele testa o painel contra aquela versão. Só troque se passar.
- **Se algo quebrar depois de atualizar:** o backup feito pelo `atualizar.sh` está em `backups/`. Para voltar: `sudo ./scripts/restaurar.sh backups/rgconnect-...tar.gz`
  restaura os **dados** (não o código; para o código, `git log` e `git checkout <commit anterior>`, e `sudo docker compose up -d --build`).
- **App Windows novo:** ao mergear uma mudança em `windows-app/`, o exe precisa ser recompilado e a versão subida (README do app). O job `exe-confere` falha se não bater.

---

## Domínio próprio e troca de IP

Com **sslip.io** o IP faz parte do endereço (`hs.203.0.113.7.sslip.io`): se o IP mudar, todas as máquinas perdem o servidor. Com um **domínio seu**, trocar de IP é só mudar o registro DNS.

**Passar para um domínio próprio** (sem derrubar ninguém):

1. No DNS do seu domínio, crie **dois registros do tipo A** apontando para o IP do VPS (`PUBLIC_IP` no `.env`):
   `vpn.seudominio.com.br` (painel) e `hs.seudominio.com.br` (servidor de controle).
   Na Cloudflare, deixe a nuvem **cinza** (somente DNS): o proxy laranja não serve para a VPN. Não crie registro AAAA (IPv6).
2. Espere alguns minutos e rode: `sudo ./scripts/dominio-configurar.sh seudominio.com.br`.
3. O script confere o DNS, guarda uma cópia do `.env` (`.env.antes-dominio-<hora>`), troca os endereços, sobe os serviços e **espera o painel responder
   no endereço novo**. Se não responder, **volta sozinho ao que estava**. Por padrão ele **mantém os endereços antigos funcionando**
   (`caddy/sites/legado.caddy`): quem já entrou continua conectado, e quem entrar agora já usa o domínio.
   **Caddy instalado no próprio servidor** (o serviço `caddy` do compose desativado por um override): o script detecta isso sozinho. Ele copia os blocos
   que já existem em `/etc/caddy/Caddyfile` (os dos endereços sslip.io) para os nomes novos, com os mesmos destinos; valida com `caddy validate`; recarrega o Caddy;
   **espera os nomes novos responderem antes de mexer no `.env`**; e só então troca `HS_HOST`/`VPN_HOST` e reinicia o Headscale e o painel. Se algo falhar em qualquer
   ponto, restaura o Caddyfile e o `.env` (cópias `Caddyfile.antes-dominio-<hora>` e `.env.antes-dominio-<hora>`). Os blocos antigos ficam no Caddyfile.
   Se o Caddyfile estiver em outro caminho: `sudo CADDYFILE=/caminho/Caddyfile ./scripts/dominio-configurar.sh seudominio.com.br`.
4. Passe as máquinas antigas para o domínio com calma: no app (1.4.0 ou mais novo), **Rede > Mover para o servidor novo** (aparece quando a verificação da máquina acha que ela usa o servidor antigo; também na janela **Ferramentas > Verificar esta máquina**). O app descobre sozinho o painel e o servidor novos, confere, e pede **só a senha da rede**. Sem o app novo, é **Rede > Sair da rede** e entrar de novo (o painel entrega o endereço novo). Nos scripts de
   entrada (PowerShell, Linux), rode de novo o comando de entrada do endereço novo. **Só é obrigatório antes de trocar o IP do servidor.**
5. Quando nenhuma máquina usar mais os endereços antigos, apague `caddy/sites/legado.caddy`, esvazie `HS_HOST_LEGADO` e `VPN_HOST_LEGADO` no `.env` e rode `sudo docker compose up -d`.
   (Com o Caddy do servidor: apague os blocos antigos do Caddyfile e recarregue com `sudo systemctl reload caddy`.)

`--so-novos` desliga os endereços antigos na hora (todas as máquinas perdem o contato até serem reconectadas): só para quem tem poucas.

**Trocar o IP do servidor depois** (já com domínio próprio):

1. Aponte os dois registros A para o IP novo (baixe o TTL do DNS antes, se puder).
2. No `.env`, troque `PUBLIC_IP` e rode `sudo docker compose up -d` (o IP vai para o servidor de retransmissão embutido).
3. `sudo ./scripts/diagnostico.sh`. As máquinas reconectam sozinhas quando o DNS propagar.

---

## O que guardar fora do VPS

Se o VPS some, só o que está **fora** dele salva você. Guarde num gerenciador de senhas (e, para a chave do backup, em **dois** lugares):

| Item | Por quê |
|---|---|
| **Chave privada do backup (age)** | Sem ela, os backups externos não abrem. Nunca no mesmo lugar dos backups. |
| Senha do dono e o segredo do 2FA dele | Entrar no painel. (Também estão no `.env`, que está no backup.) |
| Credenciais do destino do backup (rclone) | Não vão no backup: sem elas você não alcança a nuvem num servidor novo. |
| Endereços dos checks de monitoramento | Para recriar os agendamentos. |
| Acesso ao provedor do VPS, ao GitHub e ao serviço de monitoramento | Para recriar o servidor e receber os alertas. |

## Referência rápida

- **Onde está tudo:** `/opt/rgconnect`. Dados em `data/` (`data/headscale`, `data/panel`, `data/caddy`), backups em `backups/`, configuração em `.env` (permissão 600; guarda segredos).
- **Logs:** `sudo docker compose logs -f panel` (também `headscale`, `caddy`). Estado: `sudo docker compose ps`.
- **Scripts:** `install.sh`, `scripts/atualizar.sh`, `backup.sh`, `backup-externo.sh`, `backup-configurar.sh`, `backup-verificar.sh`, `restaurar.sh`,
  `monitor-configurar.sh`, `heartbeat.sh`, `dominio-configurar.sh`, `diagnostico.sh`, `gerar-totp.sh`, `arquivos-configurar.sh` (arquivos pela VPN com o servidor).
- **Agendamentos:** `/etc/cron.d/rgconnect-backup` (3h) e `/etc/cron.d/rgconnect-heartbeat` (a cada 5 minutos).
- **Portas:** 22/tcp (SSH), 80/tcp, 443/tcp, 443/udp, 3478/udp. Libere também no firewall do provedor.
  A 41680/tcp (arquivos pela VPN, se ligado) fica só na interface da VPN: **não** libere no firewall do provedor.
- **Variáveis do `.env`:** veja `.env.example`; cada grupo tem um comentário.

## Limites conhecidos

- **Endereço preso ao IP** (`sslip.io`): trocar de IP exige reconectar todas as máquinas. Resolva passando para um domínio próprio (seção acima).
- **Exe sem assinatura digital:** o Windows mostra o aviso do SmartScreen no primeiro uso (adiado; depende de comprar um certificado).
  A atualização sem perguntar usa outra assinatura, própria (`scripts/assinar-app.sh`), e só liga depois que você gerar a chave.
- **Sessões entre máquinas** vêm do app Windows (autodeclaradas) e só aparecem para quem tem o app 1.5.0 ou mais novo. O tempo online vem do servidor.
- **Acesso temporário** depende de o painel estar no ar: se ele cair, a máquina sai na primeira conferência depois que voltar.
- **Windows 7 e 8 não entram na VPN:** o Tailscale atual exige Windows 10 ou 11, e o servidor recusa clientes antigos. O app avisa e sai. Alcance essas máquinas por outra da mesma rede local (compartilhar a rede local).
- **Backup externo:** quem perde a chave privada perde os backups externos (seção C).
- Os testes automáticos usam um Headscale simulado e um de verdade, **sem máquinas reais**: o que depende de máquinas conectadas (online, rotas, renomear) só se confirma no uso.

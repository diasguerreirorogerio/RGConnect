# RGConnect: guia para quem trabalha neste repositório

VPN no estilo Hamachi para suporte e acesso remoto. Headscale (servidor de controle) + painel Node.js + Caddy (HTTPS) em Docker Compose, e um app de bandeja para Windows.
O usuário e a documentação falam **português do Brasil**: mensagens de tela, README, `docs/` e textos de erro ficam em português.
Visão geral e uso: `README.md`. Rotina do administrador, emergências e restauração: `docs/OPERACAO.md`. Leia os dois antes de mudar comportamento.

## Estrutura

| Pasta | O que é |
|---|---|
| `panel/` | Painel (Node 22, Express, SQLite com `node:sqlite`). `src/policy.js` gera a política do Headscale; `src/service.js` tem as regras; `src/server.js` as rotas; `src/db.js` o banco e as migrações. `public/` é a interface (sem build, JavaScript puro). |
| `panel/test/` | Testes (`node:test`). `helpers.js` (`startServer`), `mock-headscale.js` (Headscale simulado). `integration/` roda contra um Headscale real. |
| `panel/clients/windows/` | `RGConnect.exe` e `RGConnect.version` **versionados**: é o que o painel serve para baixar e para o app se atualizar. |
| `windows-app/` | App de bandeja em C# (WinForms, .NET Framework 4.8). Compila no Linux com Mono. |
| `scripts/` | Bash: instalação, atualização, backup, restauração, monitoramento, domínio. `scripts/testes/` tem os testes deles. |
| `caddy/`, `headscale/`, `docker-compose.yml` | Implantação. |

## Comandos

```bash
cd panel && npm test                              # testes do painel (precisa de Node >= 22.13)
cd panel && npm run test:ui                       # telas no Chromium (Playwright): também roda no job test do CI
./windows-app/tests/run.sh                        # testes do núcleo do app (precisa de mono-devel)
./windows-app/build-linux.sh                      # compila o exe e copia para panel/clients/windows/
sudo ./scripts/testes/dominio.test.sh             # testes dos scripts (também backup-externo, monitoramento e ensaio); exigem root
./scripts/testes/atualizar.test.sh                # atualizar.sh: confere a saúde e volta à versão anterior (sem root)
shellcheck -S warning scripts/*.sh scripts/testes/*.sh
```

O teste contra o Headscale real (`panel/test/integration/`) só roda com `HEADSCALE_URL` e `HEADSCALE_API_KEY`; o CI sobe um Headscale na versão do `.env.example`.

## CI (todos precisam passar)

`test`, `build`, `exe-confere`, `scripts`, `headscale-real`. Não há filtro de caminhos de propósito: qualquer PR roda tudo, então os cinco podem ser exigidos como obrigatórios.

## Regras deste projeto

**O exe versionado precisa bater com o código.** O `exe-confere` recompila com o Mono e compara byte a byte (a compilação é determinística).
Mudou algo em `windows-app/`: suba a versão em `AppInfo.cs`, rode `windows-app/build-linux.sh` e faça commit de `RGConnect.exe` e `RGConnect.version`.
Os apps instalados se atualizam sozinhos quando a versão publicada é maior. Dois PRs que mexem no app conflitam no exe: junte o código-fonte, recompile e faça commit do exe resultante.

**Banco de dados: só mudanças aditivas.** Tabela nova com `CREATE TABLE IF NOT EXISTS`, coluna nova com `ALTER TABLE ... ADD COLUMN` na seção de migrações de `src/db.js` (o banco do VPS já existe). Cubra a migração com um teste que parte de um banco antigo.

**Política de acesso.** Toda a regra de quem alcança quem sai de `src/policy.js`. Redes são isoladas por padrão; "suporte" alcança todas e ninguém alcança de volta; ligações entre redes valem num sentido e podem ser só de algumas máquinas (a lista de máquinas do Tailscale é simétrica: quem pode falar com uma máquina a enxerga).

**Segurança que não pode piorar:**
- senhas com scrypt; sessões assinadas (`SESSION_SECRET`); 2FA TOTP de uso único; sessões encerradas ao trocar senha ou 2FA;
- códigos de recuperação do 2FA: só o hash no banco, uso único, gerar exige a senha, cada uso vai para o registro e para o Telegram; redefinir o 2FA os apaga;
- ninguém desativa, rebaixa ou remove a própria conta;
- `X-RGConnect` contra CSRF nas rotas que alteram algo; CSP `script-src 'self'` (sem JavaScript inline);
- senha de rede com no mínimo 10 caracteres e travamento por tentativas;
- dado que vem do app Windows (versão, saúde da máquina) é **autodeclarado**: serve só para exibir, nunca para decidir acesso;
- nada de segredo (chaves, tokens, `.env`) em código, logs, relatórios, PRs ou capturas.

**Como testar.** Toda mudança de comportamento leva teste. O padrão do painel é o Headscale simulado + `startServer`. O `startServer` chama o `createApp` e não passa pela execução direta (`node src/server.js`): mudou o que roda na subida, o `test/subida.test.js` sobe o painel como o contêiner sobe e precisa continuar passando. Antes de confiar num teste novo, quebre a mudança de propósito (mutação) e veja o teste falhar. Para telas: `npm run test:ui` abre cada diálogo no Chromium (desktop e celular, claro e escuro) e roda no CI; tela ou diálogo novo que ele não alcança (aberto por um botão sem `id` fora da lista de uma máquina) precisa ser acrescentado lá. Confira também as capturas. Para o app: `windows-app/tests/UiSnapshot.cs` com Xvfb.

**Scripts de Bash.** Passam no `shellcheck -S warning`, são idempotentes, fazem cópia do que alteram e voltam atrás sozinhos se algo falhar. Testes com `docker`, `curl`, `caddy` e `systemctl` falsos no `PATH`.

## O servidor de produção

- Instalado em `/opt/rgconnect`. O Caddy é **instalado no próprio servidor**: o serviço `caddy` do compose é desativado por um override local (que não está no repositório). `dominio-configurar.sh` detecta isso. Não assuma o Caddy do compose.
- Domínio: `vpn.rgconnect.tech` (painel) e `hs.rgconnect.tech` (servidor de controle). Os endereços antigos `*.sslip.io` continuam ativos até todas as máquinas migrarem.
- Há uma sessão do Claude rodando no próprio VPS. Não rode nada nele a partir daqui; entregue o comando e peça o resultado ao usuário. Antes de entregar um script que mexe em Caddy, `.env` ou contêineres, confira como o VPS está montado.
- Nada que mexe em produção sem o usuário pedir: backup, troca de IP ou domínio, apagar máquinas ou redes.

## Fluxo de trabalho

- Uma branch por assunto; nunca duas sessões ou pessoas na mesma branch. Antes de começar, traga a `main` mais recente.
- Abra o PR como **rascunho**, com descrição que diga o que mudou, como foi testado e **o que não foi testado** (o app Windows e o VPS real não rodam no ambiente de desenvolvimento).
- Marcar como pronto e fazer o merge (squash) só quando o usuário pedir, e só com o CI verde.
- Não reescreva histórico de branch já publicada; não faça `push --force`.
- Os PRs do Dependabot (npm, docker, github-actions) entram como qualquer outro: leia o que muda e rode os testes antes.

## Limites conhecidos (diga ao usuário, não esconda)

Roteiro para conferir o app num Windows real, item por item: `docs/TESTE-WINDOWS.md`. Quando o usuário mandar o resultado, tire daqui o que passou (com a data) e corrija o que falhou.

**Em uso de verdade (o usuário confirmou em produção, com o Headscale do VPS e PCs Windows 10 com o Tailscale reais):** entrar numa rede pelo app, o endereço do painel em **Configurações**, a janela **Verificar esta máquina** e o selo "usa o servidor antigo" sumindo depois da troca para `vpn.rgconnect.tech` e `hs.rgconnect.tech`, e a ligação entre redes mostrando só as máquinas certas na outra rede. O resultado de cada conferência da verificação não foi checado um a um.

- Nada foi exercitado no VPS real de ponta a ponta: backup externo, monitoramento, restauração. O `backup-ensaio.sh` tem teste com `docker` falso; não rodou no VPS.
- Telegram e celular reais não foram testados por aqui. O cliente Tailscale real só foi exercitado no "Entrar pelo celular" (Linux) e no uso em produção descrito acima. Os avisos pelo WhatsApp (CallMeBot e Evolution API v2) só foram testados contra servidores simulados, com o formato das documentações; a resposta de recusa da CallMeBot é reconhecida pelo texto.
- App 1.12 (certificados digitais A1 no inventário): a interpretação do certificado tem teste; a leitura do repositório do Windows (`X509Store`) não foi exercitada num Windows real.
- App 1.13 (qualidade da conexão): a interpretação do `tailscale netcheck --format=json` tem teste com o formato da documentação; o comando num Windows real e com o DERP embutido do Headscale não foi exercitado. O diálogo **Conexão** e o gráfico são abertos pelo teste das telas (Chromium, no CI) com medições simuladas; com medições de uma loja de verdade, não.
- App 1.14 (teste de velocidade): medido no Linux (Mono) contra um servidor HTTP local; o servidor da Cloudflare de verdade, um Windows real e o consumo de dados numa internet 4G não foram exercitados.
- E-mail (SMTP próprio em `src/email.js`, sem dependência nova): testado contra um servidor SMTP simulado (STARTTLS, SSL, login e recusas); nenhum provedor real (Gmail, Microsoft 365, hospedagem) foi exercitado.
- App 1.15 (reiniciar pelo painel): a conversa com o painel e a janela (Xvfb, com tamanho fixo porque o AutoSize do Mono cortava os botões) foram testadas no Linux; o `shutdown /r` num Windows real, a janela por cima das outras e o comportamento com a sessão bloqueada não foram exercitados.
- App 1.16 (print da tela): a redução e o JPEG foram testados no Linux (Mono, libgdiplus) e a janela no Xvfb; o print de verdade (`CopyFromScreen` de várias telas, sessão bloqueada, escala de tela do Windows) não foi exercitado num Windows real.
- App 1.17 (autorização da loja antes do acesso): o painel tem teste de ponta a ponta com o app simulado (permitir, negar, sem resposta, uso único, pulo do administrador) e a janela foi conferida no Xvfb; a janela num Windows real não foi testada. É um aviso com registro, não um bloqueio da VPN: quem está no PC de suporte abre o RDP direto pelo IP.
- App 1.18 (ações rápidas): a leitura do pedido, a lista e o script têm teste no Linux; o CI do Windows prepara com o próprio app como administrador, confere as permissões da pasta e faz a tarefa SYSTEM limpar a fila de impressão e reiniciar um serviço. O UAC de verdade com uma pessoa clicando, num PC de loja, não foi testado. Qualquer programa do usuário da máquina pode pedir as mesmas ações (a pasta de pedidos é dele).
- Troca de internet da loja (`src/public-ip.js`): testada com o `X-Forwarded-For` que o Caddy põe; o Caddy do servidor, uma loja de verdade caindo para o 4G e o comportamento do .NET Framework numa internet com IPv4 e IPv6 (se alternar entre os dois, pareceria troca) não foram exercitados.
- Gravação da tela pelo navegador: os parâmetros que vão para o Guacamole, o registro, o prazo e as permissões têm teste; o guacd de verdade gravando em `data/panel/gravacoes` (permissão da pasta: painel e guacd são o usuário 1000 nas imagens), o tamanho dos arquivos e o tocador (`/gravacao`, `Guacamole.SessionRecording` do guacamole-common-js 1.5.5 dentro do painel) num navegador não foram exercitados.
- App 1.19 (conversa com a loja): a leitura da conversa, a conversa com um painel simulado e a janela (Xvfb) foram testadas no Linux (Mono); a janela num Windows real (por cima das outras quando a equipe responde, o aviso da bandeja) não foi exercitada.
- App 1.20 (erros do Windows e do PDV): a classificação dos eventos (com os parâmetros e textos no formato da documentação, em inglês e português) e o envio têm teste no Linux; a leitura do log de eventos (`EventLog`) num Windows real, a velocidade com logs grandes e os parâmetros de cada evento em versões diferentes do Windows não foram exercitados.
- App 1.21 (periféricos do caixa): a montagem da lista e o envio têm teste no Linux; a leitura de verdade no Windows (impressoras pelo `EnumPrinters`, portas COM pelo registro, USB pela SetupAPI) e se uma impressora USB desconectada aparece como offline em cada driver não foram exercitados.
- App 1.22 (scripts aprovados): o pedido, o SHA-256, a montagem do comando (`-EncodedCommand`, saída num arquivo quando elevado) e a janela de autorização (Xvfb) têm teste no Linux; o PowerShell rodando de verdade num Windows, o UAC com uma pessoa clicando e a leitura da saída do processo elevado não foram exercitados.
- App 1.23 (instalar programas): o pedido, a conferência do link (só do painel), do tamanho e do SHA-256, o comando do `msiexec` e os códigos de saída têm teste no Linux; o download de verdade de um arquivo grande pelo Caddy, o UAC com uma pessoa clicando e instaladores reais (.msi e .exe silenciosos) num Windows não foram exercitados.
- App 1.24 (backup do banco da loja): a configuração, a busca do `pg_dump`, a senha guardada (com uma cifra falsa no lugar da DPAPI), o horário e o envio para o serviço do VPS (com o `age` de verdade, pelo código do app no Mono) têm teste no Linux; o `pg_dump` contra um PostgreSQL de verdade, a DPAPI num Windows e a regra da VPN entre uma loja e o VPS num Headscale real com máquinas conectadas não foram exercitados.
- Tela pelo navegador (Guacamole): o CI confere contra um Guacamole real que o pacote do painel é aceito e vence (o Guacamole aceita o mesmo pacote de novo dentro do minuto: o uso único é do link do painel); a conexão RDP de verdade (guacd alcançando a loja pelo Tailscale do VPS através da rede do Docker), o Caddy do servidor e a tela no navegador não foram exercitados.
- Saúde do servidor (`src/server-health.js`): backup, monitoramento, disco e certificados têm teste com arquivos e conexões simulados, e o `/version` foi conferido contra o Headscale 0.29.7 real; os arquivos gravados pelo `backup.sh` e pelo `heartbeat.sh` do VPS de verdade e a conferência do certificado de dentro do contêiner (alguns VPS não alcançam o próprio IP) não foram exercitados. Os avisos dela (duas conferências seguidas, lembrete diário, "voltou ao normal") têm teste com relógio e canais simulados; a mensagem num Telegram real não foi vista.
- O exe não é assinado digitalmente (o Windows pode avisar na primeira execução).
- Windows 7 e 8 não são suportados (o Tailscale atual exige Windows 10+); o app avisa e sai. A leitura da versão pelo registro não foi exercitada num Windows real.
- Funcionalidades que só funcionam no Windows (registro, firewall, porta 3389 em "Verificar esta máquina") têm a lógica testada; a janela já foi aberta num Windows real, mas o resultado de cada leitura não foi conferido.
- "Mover para o servidor novo" pede a senha da rede (de propósito: o painel não tem como provar que quem pede é a máquina, e dado autodeclarado não decide acesso). A entrada em si é o mesmo fluxo de "Entrar em uma rede", que não foi exercitado com o cliente Tailscale real.
- "Entrar pelo celular" foi validado de ponta a ponta com um Headscale 0.29.7 e um cliente Tailscale 1.82 reais (Linux, modo usuário); os apps de Android e iPhone e os textos dos menus deles não foram testados. O PWA foi conferido no Chromium (instalabilidade e modo offline); Safari/iOS não.
- App 1.5.0 (latência, menu Máquinas, reconexão automática, registro de sessões, atualização assinada): a lógica tem teste, mas `tailscale ping`, `tailscale up` sem administrador, o campo `Active` como sinal de conexão e o `sc` do serviço não foram exercitados num Windows real.
- App 1.6.0 (inventário e Wake-on-LAN): a lógica tem teste (inclusive o pacote mágico enviado por UDP no Linux), mas a leitura do registro, da memória e dos programas instalados e o Wake-on-LAN de verdade não foram exercitados num Windows real.
- App 1.11 (saúde do Windows: reinício pendente, última atualização, antivírus pela Central de Segurança, Tailscale antigo): a leitura do registro e do PowerShell não foi exercitada num Windows real; só a interpretação tem teste.
- Acesso temporário e revogar chave usam o campo `preAuthKey` da máquina no Headscale (com reserva por nome e horário); isso só foi conferido no Headscale simulado.
- App 1.7.0 (CPU, memória e tempo ligado; enviar arquivos pela VPN): a lógica e um envio real entre dois processos foram testados no Linux (Mono), mas a leitura dos contadores do Windows, a regra do firewall (`netsh`), a escuta no IP da VPN e a marca "veio de fora" não foram exercitadas num Windows real.
- Assinatura pelo Windows (`ferramentas/assinatura-windows`): os testes rodam no Windows PowerShell do CI e conferem a assinatura com o próprio app; o duplo clique num PC de verdade, a área de transferência e o download do GitHub fora do CI não foram exercitados.
- Arquivos com o servidor (`scripts/rgconnect-arquivos.py`, `arquivos-configurar.sh`): testado com `tailscale`, `systemctl` e `ufw` falsos e com o `FileTransfer.cs` do app pelo Mono; o serviço no systemd de verdade, o nome da rede como o `tailscale status` mostra com o Headscale e a política alcançando o servidor não foram exercitados.
- Navegar pela internet de uma loja (app 1.8.0, exit node): a lógica do painel e do app tem teste com o Headscale simulado, mas a saída em si (`tailscale set --advertise-exit-node` e `--exit-node` no Windows, o suporte usando a internet da loja com o `*` da política) não foi exercitada com Headscale e Tailscale reais.
- Horário de acesso por rede: a política gerada (sem `*` no suporte, com `autogroup:internet`) é conferida contra o Headscale real do CI, mas o corte das conexões abertas em cerca de 1 minuto e a navegação pela internet de outra loja com `autogroup:internet` não foram exercitados com clientes Tailscale reais.
- App 1.9.0 (pedir ajuda e mensagem do suporte na tela): a lógica, a conversa com um painel simulado e as janelas (Xvfb) foram testadas no Linux (Mono); a janela por cima das outras e o aviso da bandeja não foram exercitados num Windows real, e os avisos no Telegram e no WhatsApp só com servidores simulados.
- App 1.10.0 (vigiar aparelhos da rede local): o teste de porta foi exercitado no Linux (Mono) contra portas locais e a conversa com um painel simulado; num Windows real, com aparelhos de verdade e com mais de uma placa de rede, não. O cartão e o diálogo **Vigiar aparelho** são abertos pelo teste das telas (Chromium, no CI), sem aparelhos cadastrados.
- Backlog em aberto: assinatura digital do exe (Authenticode), cliente macOS.

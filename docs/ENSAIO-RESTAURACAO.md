# Ensaio de restauração

Um backup que nunca foi restaurado é uma esperança, não um backup. Este guia tem **três níveis**, do mais rápido ao mais completo. Quanto mais fundo, mais raramente se faz.

| Nível | O que prova | Quanto leva | Quando |
|---|---|---|---|
| **1. Verificar** | O arquivo existe no destino externo, abre com a chave privada, tem os arquivos certos e os bancos estão íntegros. | 2 min | Todo mês |
| **2. Ensaio isolado** | Uma **cópia** do sistema sobe a partir do backup: o Headscale abre o banco, a chave de API funciona, as redes e as máquinas estão lá, a política foi aplicada e a senha do administrador entra. | 3 a 5 min | A cada 3 meses, e depois de mudar de versão do Headscale |
| **3. Restauração num servidor descartável** | O procedimento inteiro (servidor novo, DNS, certificado, máquinas reconectando) funciona e **quanto tempo leva**. | 1 a 2 horas | 1 ou 2 vezes por ano, e **antes** de trocar de IP ou de provedor |

O que decide se você dorme tranquilo é o nível 3: é o único que ensaia o que você faria de verdade num dia ruim.

---

## Nível 1: verificar (todo mês)

```bash
sudo ./scripts/backup-verificar.sh
```

Cole a chave privada quando ele pedir (ela não é gravada em disco). Veja [OPERACAO.md](OPERACAO.md#rotina). O `diagnostico.sh` avisa se faz mais de 45 dias.

---

## Nível 2: ensaio isolado (a cada 3 meses)

```bash
sudo ./scripts/backup-ensaio.sh
```

Pega o backup mais recente do destino externo, pede a chave privada, e sobe uma **cópia** do Headscale e do painel numa pasta temporária. No fim derruba e apaga tudo.

**É seguro rodar no VPS de produção.** O ensaio:
- usa um projeto do Docker com nome próprio (`rgensaio-...`) e um arquivo `docker-compose.yml` próprio, gerado na pasta temporária. Nunca roda `docker compose` sem esse projeto;
- não fixa nome de contêiner (não colide com os de produção);
- publica as portas **só em `127.0.0.1`**, em portas livres sorteadas (nada de 80, 443 ou 3478);
- **esvazia o Telegram e o aviso de backup** na cópia. Sem isso, o painel da cópia mandaria avisos de "máquina offline" para o seu chat e disputaria as mensagens do bot com o de produção;
- não toca em `data/`, no `.env` nem nos backups de produção.

**O que ele confere** (cada linha vira `ok` ou `FAIL`):
1. o backup abre, o `tar.gz` está íntegro e tem `.env`, os dois bancos e a chave do servidor;
2. os dois bancos passam no `PRAGMA integrity_check`;
3. o `.env` do backup tem `ADMIN_PASSWORD`, `SESSION_SECRET`, `HEADSCALE_API_KEY`, `HS_HOST` e `VPN_HOST`;
4. **quantas redes, máquinas e contas** o backup tem. Confira esses números com o que você espera: é o que voltaria numa restauração;
5. o Headscale sobe com o banco e as chaves restaurados;
6. a chave de API restaurada entra no Headscale;
7. toda rede do painel tem usuário no Headscale, e o número de máquinas bate com o do banco;
8. a política de acesso foi aplicada e menciona cada rede;
9. o painel anuncia o mesmo servidor de controle do `.env`;
10. a senha do administrador do backup entra no painel (com 2FA, "o painel pediu o código" conta como senha aceita).

Terminando com `ENSAIO OK`, ele registra a data. O `diagnostico.sh` mostra há quantos dias foi o último ensaio.

**Variações:**

```bash
sudo ./scripts/backup-ensaio.sh ARQUIVO.tar.gz.age        # um backup específico (local ou nome no destino)
AGE_IDENTITY=chave.txt sudo -E ./scripts/backup-ensaio.sh # chave num arquivo (apague depois: shred -u chave.txt)
sudo ./scripts/backup-ensaio.sh --sem-docker              # só os arquivos e os bancos; não sobe nada
```

**Se der `FAIL`:** o próprio texto diz o que faltou. Os casos mais comuns:

| Mensagem | O que fazer |
|---|---|
| `não consegui abrir o backup: chave errada` | Você está usando a chave de outro destino. Veja a seção C de [OPERACAO.md](OPERACAO.md#c-perdi-a-chave-privada-do-backup). |
| `falta data/headscale/noise_private.key` | O backup é antigo ou foi feito errado. Rode `sudo ./scripts/backup.sh` e ensaie de novo. **Sem essa chave, as máquinas não reconhecem o servidor.** |
| `banco ... com problema` | O backup está corrompido. Use o anterior (`rclone lsf`) e investigue o disco. |
| `redes do painel sem usuário no Headscale` | O painel e o Headscale foram copiados em momentos diferentes. Faça um backup novo (o `backup.sh` para os serviços durante a cópia). |
| `a senha do administrador do backup NÃO entra` | O `.env` do backup não bate com o banco do painel. Veja a seção D de [OPERACAO.md](OPERACAO.md#d-perdi-o-acesso-de-administrador). |
| `o Headscale não respondeu` | Falta imagem/versão do Headscale, ou o banco é de uma versão mais nova que a do `.env`. Veja `HEADSCALE_VERSION`. |

---

## Nível 3: restauração num servidor descartável (1 ou 2 vezes por ano)

O objetivo é **cronometrar** o procedimento e achar o que está faltando no papel. Faça com calma, de manhã, com tempo.

**Antes de começar:**
- Alugue um servidor Linux pequeno e **descartável** (Ubuntu 22.04+ ou Debian 12+, 1 vCPU e 1 GB bastam). Custa centavos por hora. Apague no fim.
- Tenha em mãos a **chave privada do backup** e a configuração do destino (`rclone config`).
- **Não mude o DNS de produção.** O ensaio **não pode** fazer as máquinas reais falarem com o servidor de teste. Se o DNS de `hs.` e `vpn.` continuar apontando para o servidor de verdade, as máquinas nem notam o teste.
- Anote a hora de início.

**Roteiro** (os passos de verdade estão na [seção B de OPERACAO.md](OPERACAO.md#b-restaurar-num-vps-novo); aqui vai o que conferir em cada etapa):

| # | Passo | O que conferir | Tempo |
|---|---|---|---|
| 1 | Servidor novo, `git clone`, `sudo ./install.sh` | Sobe sem erro. | |
| 2 | Instalar `age` e `rclone`, `rclone config` | O destino lista os backups (`rclone lsf`). | |
| 3 | `sudo ./scripts/backup-ensaio.sh` | `ENSAIO OK`. | |
| 4 | Restaurar de verdade: `AGE_IDENTITY=chave.txt sudo -E ./scripts/restaurar.sh ARQUIVO.tar.gz.age`; `shred -u chave.txt` | Termina sem erro. | |
| 5 | Ajustar `PUBLIC_IP`, `HS_HOST` e `VPN_HOST` do `.env` para o servidor de teste (um nome `sslip.io` do IP novo serve) e `sudo docker compose up -d` | O Caddy emite o certificado (alguns minutos). | |
| 6 | Abrir o painel do servidor de teste | As redes e as máquinas aparecem (todas **offline**: nenhuma máquina real vai até lá). | |
| 7 | **Entrar uma máquina de teste** no servidor novo: um PC ou VM que não seja de produção, pelo script de entrada | Ela aparece online na rede certa. | |
| 8 | Fazer um backup no servidor novo (`sudo ./scripts/backup.sh`) | Cria o arquivo sem erro. | |
| 9 | **Apagar o servidor de teste** | Confirme no painel do provedor que ele sumiu. | |

**No fim, preencha o registro** (copie para o seu caderno ou uma planilha):

| Data | Backup usado | Tempo total | O que deu errado | O que mudei no papel |
|---|---|---|---|---|
| | | | | |

**O que fazer com o tempo medido:** ele é o seu tempo real de recuperação. Se for maior do que você aceita (por exemplo, mais de 2 horas), o que mais atrasa costuma ser: criar o servidor, o DNS propagar e o certificado sair. Com **domínio próprio** (`hs.` e `vpn.` seus), o DNS é só trocar o registro A e as máquinas reconectam sozinhas.

---

## Depois de qualquer ensaio

- Se achou um problema: **corrija e ensaie de novo** antes de considerar resolvido.
- Se o ensaio ensinou algo que não estava escrito, **ponha no papel** (aqui ou em [OPERACAO.md](OPERACAO.md)).
- A cópia de teste não guarda nada: o `backup-ensaio.sh` apaga a pasta temporária e o projeto do Docker no fim, mesmo quando falha.

## Limites

- O ensaio isolado **não** testa: DNS, certificado, Caddy, e uma máquina real conectando. Isso é do nível 3.
- Ele depende do `docker` e do `python3`. Sem Docker, use `--sem-docker` (confere só os arquivos e os bancos).
- Não foi exercitado com o Docker de verdade no ambiente de desenvolvimento: a primeira execução real é a sua. Se algo no Docker falhar, o `FAIL` mostra o motivo, e o `--sem-docker` continua funcionando.

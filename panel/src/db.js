import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'rgconnect.sqlite'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    -- espera até 5 s quando outro processo (o backup, o ensaio, um sqlite3 aberto) segura a escrita, em vez de errar na hora
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS networks (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      name          TEXT NOT NULL UNIQUE,          -- nome técnico = usuário no Headscale
      display_name  TEXT NOT NULL,
      description   TEXT NOT NULL DEFAULT '',
      password_hash TEXT NOT NULL,
      hs_user_id    TEXT,
      is_support    INTEGER NOT NULL DEFAULT 0,    -- rede de técnicos: acessa todas as redes
      join_enabled  INTEGER NOT NULL DEFAULT 1,
      max_members   INTEGER NOT NULL DEFAULT 50,
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS invites (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      network_id  INTEGER NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
      code        TEXT NOT NULL UNIQUE,
      max_uses    INTEGER NOT NULL DEFAULT 1,
      uses        INTEGER NOT NULL DEFAULT 0,
      expires_at  TEXT NOT NULL,
      note        TEXT NOT NULL DEFAULT '',
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id          TEXT PRIMARY KEY,
      username    TEXT NOT NULL,
      expires_at  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS join_requests (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      network_id  INTEGER NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
      token_hash  TEXT NOT NULL,
      hostname    TEXT NOT NULL,
      ip          TEXT NOT NULL DEFAULT '',
      status      TEXT NOT NULL DEFAULT 'pending',   -- pending, approved, rejected, used
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      decided_at  TEXT,
      decided_by  TEXT
    );

    -- Versão do app Windows que cada máquina informa (autodeclarada, só para exibição). Chave: IP da máquina na VPN.
    CREATE TABLE IF NOT EXISTS app_versions (
      ip          TEXT PRIMARY KEY,
      version     TEXT NOT NULL,
      reported_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Histórico dos avisos pelo Telegram (enviados e falhos), para notar que ele parou sem entrar no VPS.
    CREATE TABLE IF NOT EXISTS notice_log (
      id    INTEGER PRIMARY KEY AUTOINCREMENT,
      ts    TEXT NOT NULL DEFAULT (datetime('now')),
      kind  TEXT NOT NULL,
      ok    INTEGER NOT NULL,
      text  TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT ''
    );

    -- Ligações entre redes: as máquinas da rede "de" podem iniciar conexões para a rede "para" (um sentido).
    -- Nos dois sentidos são duas linhas.
    CREATE TABLE IF NOT EXISTS network_links (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      from_id     INTEGER NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
      to_id       INTEGER NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
      created_by  TEXT NOT NULL DEFAULT '',
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (from_id, to_id),
      CHECK (from_id <> to_id)
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      ts      TEXT NOT NULL DEFAULT (datetime('now')),
      actor   TEXT NOT NULL,
      action  TEXT NOT NULL,
      detail  TEXT NOT NULL DEFAULT '',
      ip      TEXT NOT NULL DEFAULT ''
    );
  `);

  // Migrações de bancos criados por versões anteriores.
  const cols = db.prepare('PRAGMA table_info(networks)').all().map((c) => c.name);
  if (!cols.includes('require_approval')) {
    db.exec('ALTER TABLE networks ADD COLUMN require_approval INTEGER NOT NULL DEFAULT 0');
  }
  if (!cols.includes('notify_offline')) {
    db.exec('ALTER TABLE networks ADD COLUMN notify_offline INTEGER NOT NULL DEFAULT 0');
  }
  if (!cols.includes('allowed_ports')) {
    // regras por porta: '' = todas as portas; senão, lista como "3389,5432,udp:53" (veja normalizePorts em policy.js)
    db.exec("ALTER TABLE networks ADD COLUMN allowed_ports TEXT NOT NULL DEFAULT ''");
  }
  if (!cols.includes('access_schedule')) {
    // horário de acesso: '' = sem restrição; senão JSON {days, start, end} em horário de Brasília (veja schedule.js)
    db.exec("ALTER TABLE networks ADD COLUMN access_schedule TEXT NOT NULL DEFAULT ''");
  }
  if (!cols.includes('open_until')) {
    // aberta fora do horário por um administrador até esta hora (UTC, 'YYYY-MM-DD HH:MM:SS'); '' = sem exceção
    db.exec("ALTER TABLE networks ADD COLUMN open_until TEXT NOT NULL DEFAULT ''");
  }
  if (!cols.includes('alerts_paused_until')) {
    // avisos da loja pausados até esta hora (UTC, 'YYYY-MM-DD HH:MM:SS'); '' = não pausados (veja alert-pause.js)
    db.exec("ALTER TABLE networks ADD COLUMN alerts_paused_until TEXT NOT NULL DEFAULT ''");
  }
  if (!cols.includes('speed_test')) {
    // 1 = testar a velocidade da internet da loja de madrugada (veja speed-test.js)
    db.exec('ALTER TABLE networks ADD COLUMN speed_test INTEGER NOT NULL DEFAULT 0');
  }
  if (!cols.includes('report_emails')) {
    // e-mails que recebem o relatório mensal desta rede (separados por vírgula; '' = nenhum). Veja report-email.js
    db.exec("ALTER TABLE networks ADD COLUMN report_emails TEXT NOT NULL DEFAULT ''");
  }
  if (!cols.includes('require_consent')) {
    // 1 = a loja precisa clicar em Permitir antes do RDP ou da tela pelo navegador (veja consents.js)
    db.exec('ALTER TABLE networks ADD COLUMN require_consent INTEGER NOT NULL DEFAULT 0');
  }
  if (!cols.includes('quick_services')) {
    // serviços do Windows que a equipe pode reiniciar pelas ações rápidas, "A, B" (veja quick-actions.js)
    db.exec("ALTER TABLE networks ADD COLUMN quick_services TEXT NOT NULL DEFAULT ''");
  }
  const reqCols = db.prepare('PRAGMA table_info(join_requests)').all().map((c) => c.name);
  if (!reqCols.includes('auth_id')) {
    // pedido de entrada de um celular: o código de registro (hskey-authreq-...) que o Headscale mostrou no celular
    db.exec("ALTER TABLE join_requests ADD COLUMN auth_id TEXT NOT NULL DEFAULT ''");
  }
  const verCols = db.prepare('PRAGMA table_info(app_versions)').all().map((c) => c.name);
  if (!verCols.includes('health')) {
    // lista JSON de códigos de saúde que o app informou (só exibição)
    db.exec("ALTER TABLE app_versions ADD COLUMN health TEXT NOT NULL DEFAULT '[]'");
  }
  const linkCols = db.prepare('PRAGMA table_info(network_links)').all().map((c) => c.name);
  if (!linkCols.includes('machines')) {
    // '' = todas as máquinas da rede de origem; senão, lista JSON com os ids das máquinas que podem iniciar conexões
    db.exec("ALTER TABLE network_links ADD COLUMN machines TEXT NOT NULL DEFAULT ''");
  }
  const invCols = db.prepare('PRAGMA table_info(invites)').all().map((c) => c.name);
  if (!invCols.includes('access_hours')) {
    // acesso temporário: 0 = a máquina fica na rede; N = a máquina que entrar por este convite sai sozinha depois de N horas
    db.exec('ALTER TABLE invites ADD COLUMN access_hours INTEGER NOT NULL DEFAULT 0');
  }

  db.exec(`
    -- Máquinas que entraram por um convite de acesso temporário. A chave (key_id) liga o pedido à máquina quando ela aparece no
    -- Headscale; node_id fica preenchido a partir daí. ended_at preenchido = encerrado (expirou, encerrado antes ou nunca entrou).
    CREATE TABLE IF NOT EXISTS temp_access (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      network_id   INTEGER NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
      invite_id    INTEGER,
      key_id       TEXT NOT NULL DEFAULT '',
      hostname     TEXT NOT NULL DEFAULT '',
      node_id      TEXT,
      node_name    TEXT NOT NULL DEFAULT '',
      created_at   TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at   TEXT NOT NULL,
      ended_at     TEXT,
      ended_reason TEXT NOT NULL DEFAULT '',
      ended_by     TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS temp_access_open ON temp_access (ended_at);

    -- Períodos em que cada máquina ficou online, vistos pelo painel no Headscale (uma leitura por minuto).
    -- ended_at NULL = online agora.
    CREATE TABLE IF NOT EXISTS node_sessions (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id     TEXT NOT NULL,
      node_name   TEXT NOT NULL DEFAULT '',
      network     TEXT NOT NULL DEFAULT '',
      ip          TEXT NOT NULL DEFAULT '',
      started_at  TEXT NOT NULL,
      ended_at    TEXT
    );
    CREATE INDEX IF NOT EXISTS node_sessions_open ON node_sessions (node_id, ended_at);
    CREATE INDEX IF NOT EXISTS node_sessions_started ON node_sessions (started_at);

    -- Conexões entre máquinas informadas pelo app Windows (houve tráfego de uma máquina para a outra). AUTODECLARADO: só exibição.
    CREATE TABLE IF NOT EXISTS peer_sessions (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      src_ip      TEXT NOT NULL,
      src_name    TEXT NOT NULL DEFAULT '',
      src_network TEXT NOT NULL DEFAULT '',
      dst_ip      TEXT NOT NULL,
      dst_name    TEXT NOT NULL DEFAULT '',
      dst_network TEXT NOT NULL DEFAULT '',
      started_at  TEXT NOT NULL,
      ended_at    TEXT NOT NULL,
      reported_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (src_ip, dst_ip, started_at)
    );
    CREATE INDEX IF NOT EXISTS peer_sessions_started ON peer_sessions (started_at);

    -- Inventário que o app Windows informa (sistema, discos, placas de rede, programas). AUTODECLARADO: só exibição e o MAC
    -- do Wake-on-LAN. Chave: IP da máquina na VPN.
    -- CPU, memória e tempo ligado informados pelo app (1.7.0+), a cada 5 minutos. Autodeclarado: só exibição.
    CREATE TABLE IF NOT EXISTS app_metrics (
      ip          TEXT PRIMARY KEY,
      cpu         INTEGER,
      mem         INTEGER,
      uptime_s    INTEGER,
      reported_at TEXT NOT NULL
    );

    -- Qualidade da conexão informada pelo app (1.13.0+), a cada 15 minutos: latência até o retransmissor mais próximo, UDP,
    -- NAT difícil e conexões ativas diretas ou pelo relé. Autodeclarado: só exibição. Guarda 31 dias.
    CREATE TABLE IF NOT EXISTS conn_samples (
      ip            TEXT NOT NULL,
      at            TEXT NOT NULL,
      derp_ms       INTEGER,
      udp           INTEGER NOT NULL DEFAULT 1,
      hard_nat      INTEGER NOT NULL DEFAULT 0,
      direct_peers  INTEGER NOT NULL DEFAULT 0,
      relay_peers   INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS conn_samples_ip ON conn_samples (ip, at);

    -- Testes de velocidade da internet das lojas (app 1.14.0+), um por dia de madrugada. Autodeclarado: só exibição e aviso.
    CREATE TABLE IF NOT EXISTS speed_tests (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      network    TEXT NOT NULL,
      ip         TEXT NOT NULL,
      node_name  TEXT NOT NULL DEFAULT '',
      day        TEXT NOT NULL,
      at         TEXT NOT NULL,
      down_mbps  REAL NOT NULL,
      up_mbps    REAL
    );
    CREATE INDEX IF NOT EXISTS speed_tests_net ON speed_tests (network, at);

    -- Pedidos de reinício pelo painel (agora ou marcado). status: pendente, reiniciando, cancelado, substituido, vencido, sem_resposta.
    CREATE TABLE IF NOT EXISTS reboot_requests (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id       TEXT NOT NULL,
      node_name     TEXT NOT NULL DEFAULT '',
      network       TEXT NOT NULL DEFAULT '',
      ip            TEXT NOT NULL,
      requested_by  TEXT NOT NULL DEFAULT '',
      created_at    TEXT NOT NULL,
      run_at        TEXT NOT NULL,
      delivered_at  TEXT,
      rebooting_at  TEXT,
      postponed     INTEGER NOT NULL DEFAULT 0,
      status        TEXT NOT NULL DEFAULT 'pendente'
    );
    CREATE INDEX IF NOT EXISTS reboot_requests_open ON reboot_requests (status, ip);

    -- Print da tela sob pedido: a loja aceita na tela; a imagem fica 7 dias. status: pendente, enviado, recusado, sem_resposta, vencido.
    CREATE TABLE IF NOT EXISTS screenshot_requests (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id       TEXT NOT NULL,
      node_name     TEXT NOT NULL DEFAULT '',
      network       TEXT NOT NULL DEFAULT '',
      ip            TEXT NOT NULL,
      requested_by  TEXT NOT NULL DEFAULT '',
      created_at    TEXT NOT NULL,
      delivered_at  TEXT,
      answered_at   TEXT,
      status        TEXT NOT NULL DEFAULT 'pendente',
      win_user      TEXT NOT NULL DEFAULT '',
      image         BLOB,
      mime          TEXT NOT NULL DEFAULT '',
      has_image     INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS screenshot_requests_open ON screenshot_requests (status, ip);

    CREATE TABLE IF NOT EXISTS consent_requests (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id       TEXT NOT NULL,
      node_name     TEXT NOT NULL DEFAULT '',
      network       TEXT NOT NULL DEFAULT '',
      ip            TEXT NOT NULL,
      kind          TEXT NOT NULL,
      requested_by  TEXT NOT NULL DEFAULT '',
      reason        TEXT NOT NULL DEFAULT '',
      created_at    TEXT NOT NULL,
      delivered_at  TEXT,
      answered_at   TEXT,
      status        TEXT NOT NULL DEFAULT 'pendente',
      win_user      TEXT NOT NULL DEFAULT '',
      skip_reason   TEXT NOT NULL DEFAULT '',
      used_at       TEXT
    );
    CREATE INDEX IF NOT EXISTS consent_requests_open ON consent_requests (status, ip);

    CREATE TABLE IF NOT EXISTS quick_actions (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id       TEXT NOT NULL,
      node_name     TEXT NOT NULL DEFAULT '',
      network       TEXT NOT NULL DEFAULT '',
      ip            TEXT NOT NULL,
      action        TEXT NOT NULL,
      service       TEXT NOT NULL DEFAULT '',
      requested_by  TEXT NOT NULL DEFAULT '',
      created_at    TEXT NOT NULL,
      delivered_at  TEXT,
      finished_at   TEXT,
      status        TEXT NOT NULL DEFAULT 'pendente',
      detail        TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS quick_actions_open ON quick_actions (status, ip);

    CREATE TABLE IF NOT EXISTS app_inventory (
      ip          TEXT PRIMARY KEY,
      data        TEXT NOT NULL,
      reported_at TEXT NOT NULL
    );

    -- Pedidos de Wake-on-LAN: valem alguns minutos; os apps ligados na mesma rede mandam o pacote mágico enquanto valem.
    CREATE TABLE IF NOT EXISTS wake_requests (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      network     TEXT NOT NULL,
      node_id     TEXT NOT NULL,
      node_name   TEXT NOT NULL DEFAULT '',
      macs        TEXT NOT NULL,
      created_by  TEXT NOT NULL DEFAULT '',
      created_at  TEXT NOT NULL,
      expires_at  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS wake_requests_open ON wake_requests (network, expires_at);

    -- Máquinas de loja liberadas como saída para a internet do suporte (exit node), até "until" (UTC). Sem linha = desligado.
    CREATE TABLE IF NOT EXISTS exit_nodes (
      node_id    TEXT PRIMARY KEY,
      node_name  TEXT NOT NULL DEFAULT '',
      network    TEXT NOT NULL DEFAULT '',
      until      TEXT NOT NULL,
      enabled_by TEXT NOT NULL DEFAULT '',
      enabled_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Pedidos de ajuda que a loja fez pelo app (informados pelo app; só avisam a equipe).
    CREATE TABLE IF NOT EXISTS help_requests (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      ip          TEXT NOT NULL,
      node_id     TEXT NOT NULL DEFAULT '',
      node_name   TEXT NOT NULL DEFAULT '',
      network     TEXT NOT NULL DEFAULT '',
      text        TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      handled_at  TEXT,
      handled_by  TEXT
    );
    -- Último pedido de ajuda por IP informado (um a cada 5 minutos).
    CREATE TABLE IF NOT EXISTS help_cooldown (
      ip  TEXT PRIMARY KEY,
      at  TEXT NOT NULL
    );
    -- Mensagens do suporte para a tela de uma máquina (entregues uma vez, valem 24 horas).
    CREATE TABLE IF NOT EXISTS machine_messages (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id       TEXT NOT NULL,
      ip            TEXT NOT NULL,
      text          TEXT NOT NULL,
      sent_by       TEXT NOT NULL DEFAULT '',
      created_at    TEXT NOT NULL,
      delivered_at  TEXT
    );
    CREATE INDEX IF NOT EXISTS machine_messages_open ON machine_messages (ip, delivered_at);

    -- Aparelhos da rede local de uma loja que o app vigia (impressora fiscal, servidor do ERP, câmeras).
    -- O estado vem do app da loja (autodeclarado): só exibe e avisa.
    CREATE TABLE IF NOT EXISTS lan_devices (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      network_id    INTEGER NOT NULL,
      name          TEXT NOT NULL,
      ip            TEXT NOT NULL,
      port          INTEGER NOT NULL,
      created_by    TEXT NOT NULL DEFAULT '',
      created_at    TEXT NOT NULL,
      fails         INTEGER NOT NULL DEFAULT 0,
      down_alerted  INTEGER NOT NULL DEFAULT 0,
      outside       INTEGER NOT NULL DEFAULT 0,
      last_ok_at    TEXT,
      last_check_at TEXT,
      checker_ip    TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS lan_devices_net ON lan_devices (network_id);

    -- Avisos de problema por máquina (disco quase cheio, verificação do app): o que já foi avisado, para não repetir.
    CREATE TABLE IF NOT EXISTS machine_alerts (
      ip          TEXT NOT NULL,
      cond        TEXT NOT NULL,
      since       TEXT NOT NULL,
      notified_at TEXT NOT NULL,
      PRIMARY KEY (ip, cond)
    );

    -- Pequenos estados do painel (ex.: de qual semana foi o último resumo semanal enviado).
    CREATE TABLE IF NOT EXISTS panel_state (
      key    TEXT PRIMARY KEY,
      value  TEXT NOT NULL
    );

    -- Anotações livres da equipe sobre cada máquina (ex.: "caixa 2, impressora fiscal"). Não é lugar de senha.
    CREATE TABLE IF NOT EXISTS node_notes (
      node_id     TEXT PRIMARY KEY,
      note        TEXT NOT NULL,
      updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
      updated_by  TEXT NOT NULL DEFAULT ''
    );

    -- Motivo de cada acesso aberto pelo painel (Área de Trabalho Remota): quem, quando, qual máquina e por quê.
    CREATE TABLE IF NOT EXISTS access_reasons (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      at         TEXT NOT NULL,
      actor      TEXT NOT NULL DEFAULT '',
      kind       TEXT NOT NULL DEFAULT 'rdp',
      node_id    TEXT NOT NULL DEFAULT '',
      node_name  TEXT NOT NULL DEFAULT '',
      network    TEXT NOT NULL DEFAULT '',
      reason     TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS access_reasons_net ON access_reasons (network, at);
  `);

  db.exec(`
    -- Grupos de lojas (etiquetas por cliente, veja groups.js). Uma rede pode estar em vários grupos.
    CREATE TABLE IF NOT EXISTS network_groups (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      name        TEXT NOT NULL,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS network_group_members (
      group_id    INTEGER NOT NULL,
      network_id  INTEGER NOT NULL,
      PRIMARY KEY (group_id, network_id)
    );
    -- Troca de internet da loja (veja public-ip.js): a internet atual de cada máquina (IPv4 público ou prefixo /64 do IPv6, visto
    -- pelo painel na consulta de cada minuto), as trocas e o nome que a equipe deu a cada internet de uma rede ("Fibra", "4G").
    CREATE TABLE IF NOT EXISTS public_ips (
      node_id     TEXT PRIMARY KEY,
      node_name   TEXT NOT NULL DEFAULT '',
      network     TEXT NOT NULL DEFAULT '',
      ikey        TEXT NOT NULL,
      since       TEXT NOT NULL,
      last_seen   TEXT NOT NULL,
      cand_key    TEXT NOT NULL DEFAULT '',
      cand_count  INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS public_ip_changes (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id    TEXT NOT NULL,
      node_name  TEXT NOT NULL DEFAULT '',
      network    TEXT NOT NULL DEFAULT '',
      old_key    TEXT NOT NULL,
      new_key    TEXT NOT NULL,
      at         TEXT NOT NULL,
      notified   INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS public_ip_changes_net ON public_ip_changes (network, at);
    CREATE TABLE IF NOT EXISTS internet_labels (
      network  TEXT NOT NULL,
      ikey     TEXT NOT NULL,
      label    TEXT NOT NULL,
      PRIMARY KEY (network, ikey)
    );

    -- Horas de suporte lançadas à mão (telefone, visita, tela pelo navegador), veja support-hours.js. at = meio-dia (Brasília) do dia.
    CREATE TABLE IF NOT EXISTS support_entries (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      network      TEXT NOT NULL,
      at           TEXT NOT NULL,
      minutes      INTEGER NOT NULL,
      description  TEXT NOT NULL DEFAULT '',
      created_by   TEXT NOT NULL DEFAULT '',
      created_at   TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS support_entries_at ON support_entries (at);

    -- Gravações da tela pelo navegador (veja recordings.js): o arquivo fica em DATA_DIR/gravacoes/<name>; deleted_at = apagado pelo prazo.
    CREATE TABLE IF NOT EXISTS screen_recordings (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      name        TEXT NOT NULL UNIQUE,
      actor       TEXT NOT NULL DEFAULT '',
      node_id     TEXT NOT NULL DEFAULT '',
      node_name   TEXT NOT NULL DEFAULT '',
      network     TEXT NOT NULL DEFAULT '',
      reason      TEXT NOT NULL DEFAULT '',
      started_at  TEXT NOT NULL,
      deleted_at  TEXT
    );

    -- Chat com a loja (veja chat.js): from_store = 1 escrito na máquina (app 1.19+), 0 escrito pela equipe no painel.
    CREATE TABLE IF NOT EXISTS chat_messages (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id       TEXT NOT NULL,
      node_name     TEXT NOT NULL DEFAULT '',
      network       TEXT NOT NULL DEFAULT '',
      ip            TEXT NOT NULL DEFAULT '',
      from_store    INTEGER NOT NULL,
      author        TEXT NOT NULL DEFAULT '',
      text          TEXT NOT NULL,
      created_at    TEXT NOT NULL,
      delivered_at  TEXT,
      read_at       TEXT
    );
    CREATE INDEX IF NOT EXISTS chat_messages_node ON chat_messages (node_id, id);

    -- Erros do Windows lidos do log de eventos pelo app (1.20+), veja windows-events.js. Autodeclarado.
    CREATE TABLE IF NOT EXISTS windows_events (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id      TEXT NOT NULL,
      node_name    TEXT NOT NULL DEFAULT '',
      network      TEXT NOT NULL DEFAULT '',
      ip           TEXT NOT NULL DEFAULT '',
      at           TEXT NOT NULL,
      kind         TEXT NOT NULL,
      app          TEXT NOT NULL DEFAULT '',
      detail       TEXT NOT NULL DEFAULT '',
      reported_at  TEXT NOT NULL,
      UNIQUE (node_id, at, kind, app)
    );
    CREATE INDEX IF NOT EXISTS windows_events_net ON windows_events (network, at);

    -- Periféricos do caixa (veja peripherals.js): a última lista que o app mandou e os aparelhos que a equipe vigia.
    CREATE TABLE IF NOT EXISTS peripheral_snapshots (
      node_id      TEXT PRIMARY KEY,
      ip           TEXT NOT NULL DEFAULT '',
      devices      TEXT NOT NULL DEFAULT '[]',
      reported_at  TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS peripheral_watch (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id        TEXT NOT NULL,
      dkey           TEXT NOT NULL,
      kind           TEXT NOT NULL,
      name           TEXT NOT NULL DEFAULT '',
      created_by     TEXT NOT NULL DEFAULT '',
      created_at     TEXT NOT NULL,
      missing_since  TEXT,
      alerted        INTEGER NOT NULL DEFAULT 0,
      UNIQUE (node_id, dkey)
    );

    -- Scripts aprovados (veja scripts-lib.js): a biblioteca, cada versão guardada e cada execução com a saída.
    CREATE TABLE IF NOT EXISTS scripts (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      name         TEXT NOT NULL,
      description  TEXT NOT NULL DEFAULT '',
      body         TEXT NOT NULL,
      needs_admin  INTEGER NOT NULL DEFAULT 0,
      version      INTEGER NOT NULL DEFAULT 1,
      updated_by   TEXT NOT NULL DEFAULT '',
      updated_at   TEXT NOT NULL,
      deleted      INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS script_versions (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      script_id    INTEGER NOT NULL,
      version      INTEGER NOT NULL,
      name         TEXT NOT NULL,
      body         TEXT NOT NULL,
      needs_admin  INTEGER NOT NULL DEFAULT 0,
      created_by   TEXT NOT NULL DEFAULT '',
      created_at   TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS script_runs (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      script_id       INTEGER NOT NULL,
      script_name     TEXT NOT NULL DEFAULT '',
      script_version  INTEGER NOT NULL,
      node_id         TEXT NOT NULL,
      node_name       TEXT NOT NULL DEFAULT '',
      network         TEXT NOT NULL DEFAULT '',
      ip              TEXT NOT NULL DEFAULT '',
      requested_by    TEXT NOT NULL DEFAULT '',
      created_at      TEXT NOT NULL,
      delivered_at    TEXT,
      finished_at     TEXT,
      status          TEXT NOT NULL,
      exit_code       INTEGER,
      output          TEXT NOT NULL DEFAULT '',
      win_user        TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS script_runs_ip ON script_runs (ip, status);

    -- Instaladores cadastrados pelo administrador e cada pedido de instalação (veja installers.js). O arquivo fica em
    -- DATA_DIR/instaladores (fora do backup do VPS).
    CREATE TABLE IF NOT EXISTS installers (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      name           TEXT NOT NULL,
      file           TEXT NOT NULL,
      original_name  TEXT NOT NULL DEFAULT '',
      kind           TEXT NOT NULL,
      args           TEXT NOT NULL DEFAULT '',
      size           INTEGER NOT NULL DEFAULT 0,
      sha256         TEXT NOT NULL,
      uploaded_by    TEXT NOT NULL DEFAULT '',
      uploaded_at    TEXT NOT NULL,
      deleted        INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS install_runs (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      installer_id    INTEGER NOT NULL,
      installer_name  TEXT NOT NULL DEFAULT '',
      node_id         TEXT NOT NULL,
      node_name       TEXT NOT NULL DEFAULT '',
      network         TEXT NOT NULL DEFAULT '',
      ip              TEXT NOT NULL DEFAULT '',
      requested_by    TEXT NOT NULL DEFAULT '',
      created_at      TEXT NOT NULL,
      delivered_at    TEXT,
      finished_at     TEXT,
      status          TEXT NOT NULL,
      token_hash      TEXT NOT NULL DEFAULT '',
      exit_code       INTEGER,
      detail          TEXT NOT NULL DEFAULT '',
      win_user        TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS install_runs_ip ON install_runs (ip, status);

    -- Backup do banco PostgreSQL da loja (veja pg-backup.js): a máquina ligada (sem senha: ela fica cifrada na própria máquina) e
    -- cada resultado que o app manda.
    CREATE TABLE IF NOT EXISTS pg_backups (
      node_id        TEXT PRIMARY KEY,
      node_name      TEXT NOT NULL DEFAULT '',
      network        TEXT NOT NULL DEFAULT '',
      db_name        TEXT NOT NULL,
      db_user        TEXT NOT NULL DEFAULT 'postgres',
      db_port        INTEGER NOT NULL DEFAULT 5432,
      hour           INTEGER NOT NULL DEFAULT 2,
      enabled        INTEGER NOT NULL DEFAULT 1,
      stale_alerted  INTEGER NOT NULL DEFAULT 0,
      updated_by     TEXT NOT NULL DEFAULT '',
      updated_at     TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pg_backup_runs (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id       TEXT NOT NULL,
      node_name     TEXT NOT NULL DEFAULT '',
      network       TEXT NOT NULL DEFAULT '',
      finished_at   TEXT NOT NULL,
      status        TEXT NOT NULL,
      bytes         INTEGER NOT NULL DEFAULT 0,
      file          TEXT NOT NULL DEFAULT '',
      detail        TEXT NOT NULL DEFAULT '',
      duration_sec  INTEGER
    );
    CREATE INDEX IF NOT EXISTS pg_backup_runs_node ON pg_backup_runs (node_id, id);
  `);
  const pdvCols = db.prepare('PRAGMA table_info(networks)').all().map((c) => c.name);
  if (!pdvCols.includes('pdv_programs')) {
    // programas do PDV desta rede ("NCAPDV.exe, ..."): travar um deles avisa (veja windows-events.js)
    db.exec("ALTER TABLE networks ADD COLUMN pdv_programs TEXT NOT NULL DEFAULT ''");
  }
  const grpCols = db.prepare('PRAGMA table_info(network_groups)').all().map((c) => c.name);
  if (!grpCols.includes('hourly_rate_cents')) {
    // valor por hora do suporte deste cliente, em centavos (0 = sem valor). Veja support-hours.js
    db.exec('ALTER TABLE network_groups ADD COLUMN hourly_rate_cents INTEGER NOT NULL DEFAULT 0');
  }
  return db;
}

export function audit(db, { actor, action, detail = '', ip = '' }) {
  db.prepare('INSERT INTO audit_log (actor, action, detail, ip) VALUES (?, ?, ?, ?)')
    .run(actor, action, typeof detail === 'string' ? detail : JSON.stringify(detail), ip || '');
  db.prepare("DELETE FROM audit_log WHERE ts < datetime('now', '-180 days')").run();
}

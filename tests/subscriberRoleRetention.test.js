const { createTestContext, getDb } = require('./helpers/testDatabase');

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW_MS = Date.UTC(2026, 11, 17, 12, 0, 0);

function insertSyncAudit(db, { id, action, result, createdAtMs }) {
  db.prepare(
    `INSERT INTO subscriber_role_sync_audit (
      discord_id,
      eligible,
      kick_active,
      manual_active,
      action,
      result,
      triggered_by_discord_id,
      trigger_type,
      reason,
      created_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, 1, 0, 1, action, result, 'admin', 'test', 'retention test', createdAtMs);
}

function insertRun(db, startedAtMs) {
  return db
    .prepare(
      `INSERT INTO subscriber_role_reconciliation_runs (
        trigger_type,
        triggered_by_discord_id,
        reason,
        started_at_ms,
        status
      ) VALUES (?, ?, ?, ?, ?)`,
    )
    .run('test', null, 'retention test', startedAtMs, 'completed').lastInsertRowid;
}

describe('subscriber role data retention', () => {
  let context;
  let db;
  let syncAuditRepository;
  let runsRepository;

  beforeEach(async () => {
    context = await createTestContext({ nodeEnv: 'test' });
    db = getDb(context.sqliteClient);
    syncAuditRepository = require('../src/database/subscriberRoleSyncAuditRepository');
    runsRepository = require('../src/database/subscriberRoleReconciliationRunsRepository');
  });

  afterEach(async () => {
    await context.cleanup();
  });

  test('aplica limites de 15 e 90 dias somente aos pares ação/resultado conhecidos', async () => {
    const cutoff15 = NOW_MS - 15 * DAY_MS;
    const cutoff90 = NOW_MS - 90 * DAY_MS;
    const syncAuditRows = [
      { id: 'absent-edge', action: 'already_correct', result: 'already_absent', createdAtMs: cutoff15 },
      { id: 'present-edge', action: 'already_correct', result: 'already_present', createdAtMs: cutoff15 },
      { id: 'absent-old', action: 'already_correct', result: 'already_absent', createdAtMs: cutoff15 - 1 },
      { id: 'present-old', action: 'already_correct', result: 'already_present', createdAtMs: cutoff15 - 1 },
      { id: 'added-edge', action: 'role_added', result: 'role_added', createdAtMs: cutoff90 },
      { id: 'removed-edge', action: 'role_removed', result: 'role_removed', createdAtMs: cutoff90 },
      { id: 'blocked-edge', action: 'not_altered', result: 'removal_blocked_discovery_incomplete', createdAtMs: cutoff90 },
      { id: 'added-old', action: 'role_added', result: 'role_added', createdAtMs: cutoff90 - 1 },
      { id: 'removed-old', action: 'role_removed', result: 'role_removed', createdAtMs: cutoff90 - 1 },
      { id: 'failed-old', action: 'not_altered', result: 'discord_api_error', createdAtMs: cutoff90 - 1 },
      { id: 'recent-failure', action: 'not_altered', result: 'eligibility_error', createdAtMs: cutoff90 + 1 },
      { id: 'unknown-old', action: 'custom_action', result: 'custom_result', createdAtMs: NOW_MS - 100 * DAY_MS },
      { id: 'mismatched-old', action: 'role_added', result: 'custom_result', createdAtMs: NOW_MS - 100 * DAY_MS },
      { id: 'invalid-time', action: 'role_added', result: 'role_added', createdAtMs: 'invalid' },
    ];
    syncAuditRows.forEach((row) => insertSyncAudit(db, row));

    const oldRunId = insertRun(db, cutoff90 - 1);
    const edgeRunId = insertRun(db, cutoff90);
    const recentRunId = insertRun(db, cutoff90 + 1);
    const invalidRunId = insertRun(db, 'invalid');

    const schedulerFactory =
      require('../src/services/adminAuditRetentionScheduler').createAdminAuditRetentionScheduler;
    const scheduler = schedulerFactory({
      config: { adminAuditRetentionDays: 30, nodeEnv: 'test' },
      lifecycleService: { isShuttingDown: jest.fn(() => false) },
      adminCommandAuditLogsRepository: { deleteOlderThan: jest.fn(() => 0) },
      subscriberRoleSyncAuditRepository: syncAuditRepository,
      subscriberRoleReconciliationRunsRepository: runsRepository,
      logger: { info: jest.fn(), warn: jest.fn() },
      now: () => NOW_MS,
    });

    const result = await scheduler.runCleanupOnce();
    expect(result).toMatchObject({
      ok: true,
      subscriberSyncAuditsRemoved: 5,
      reconciliationRunsRemoved: 1,
    });

    const remainingAuditIds = db
      .prepare('SELECT discord_id FROM subscriber_role_sync_audit')
      .all()
      .map((row) => row.discord_id);
    expect(remainingAuditIds).toEqual(
      expect.arrayContaining([
        'absent-edge',
        'present-edge',
        'added-edge',
        'removed-edge',
        'blocked-edge',
        'recent-failure',
        'unknown-old',
        'mismatched-old',
        'invalid-time',
      ]),
    );
    ['absent-old', 'present-old', 'added-old', 'removed-old', 'failed-old'].forEach((id) => {
      expect(remainingAuditIds).not.toContain(id);
    });

    const remainingRunIds = db
      .prepare('SELECT id FROM subscriber_role_reconciliation_runs')
      .all()
      .map((row) => row.id);
    expect(remainingRunIds).toEqual(expect.arrayContaining([edgeRunId, recentRunId, invalidRunId]));
    expect(remainingRunIds).not.toContain(oldRunId);
  });

  test('rejeita limites inválidos sem apagar dados', () => {
    insertSyncAudit(db, {
      id: 'keep',
      action: 'role_added',
      result: 'role_added',
      createdAtMs: NOW_MS - 100 * DAY_MS,
    });
    insertRun(db, NOW_MS - 100 * DAY_MS);

    expect(() => syncAuditRepository.deleteExpired(Number.NaN, NOW_MS)).toThrow();
    expect(() => runsRepository.deleteOlderThan(Number.POSITIVE_INFINITY)).toThrow();
    expect(syncAuditRepository.countAll()).toBe(1);
    expect(runsRepository.countAll()).toBe(1);
  });

  test('preserva timestamps em segundos, negativos, futuros e não inteiros', () => {
    const secondsMs = Math.trunc((NOW_MS - 100 * DAY_MS) / 1000);
    const farFutureMs = Date.UTC(2500, 0, 1);
    const { getTimestampMsRetentionBounds } = require('../src/database/timestampMsRetentionBounds');
    const timestampBounds = getTimestampMsRetentionBounds(NOW_MS);
    const timestampValues = [
      secondsMs,
      -1,
      farFutureMs,
      NOW_MS - 100 * DAY_MS + 0.5,
      'invalid',
    ];

    expect(NOW_MS).toBeGreaterThanOrEqual(timestampBounds.minMs);
    expect(NOW_MS).toBeLessThanOrEqual(timestampBounds.maxMs);
    expect(secondsMs).toBeLessThan(timestampBounds.minMs);
    expect(farFutureMs).toBeGreaterThan(timestampBounds.maxMs);

    timestampValues.forEach((createdAtMs, index) => {
      insertSyncAudit(db, {
        id: `invalid-audit-${index}`,
        action: 'role_added',
        result: 'role_added',
        createdAtMs,
      });
      insertRun(db, createdAtMs);
    });

    const auditRowsRemoved = syncAuditRepository.deleteExpired(
      NOW_MS - 15 * DAY_MS,
      NOW_MS - 90 * DAY_MS,
    );
    const runRowsRemoved = runsRepository.deleteOlderThan(NOW_MS - 90 * DAY_MS);

    expect(auditRowsRemoved).toBe(0);
    expect(runRowsRemoved).toBe(0);
    expect(syncAuditRepository.countAll()).toBe(timestampValues.length);
    expect(runsRepository.countAll()).toBe(timestampValues.length);

    const auditTimestamps = db
      .prepare('SELECT created_at_ms FROM subscriber_role_sync_audit ORDER BY id')
      .all()
      .map((row) => row.created_at_ms);
    const runTimestamps = db
      .prepare('SELECT started_at_ms FROM subscriber_role_reconciliation_runs ORDER BY id')
      .all()
      .map((row) => row.started_at_ms);
    expect(auditTimestamps).toEqual(timestampValues);
    expect(runTimestamps).toEqual(timestampValues);
  });

  test('não exige o índice de data para limpar auditorias com segurança', () => {
    db.exec('DROP INDEX idx_subscriber_role_sync_audit_created_at_ms');
    insertSyncAudit(db, {
      id: 'expired-without-index',
      action: 'role_added',
      result: 'role_added',
      createdAtMs: NOW_MS - 91 * DAY_MS,
    });

    const removed = syncAuditRepository.deleteExpired(
      NOW_MS - 15 * DAY_MS,
      NOW_MS - 90 * DAY_MS,
    );
    const index = db
      .prepare(
        "SELECT COUNT(1) AS count FROM sqlite_master WHERE type='index' AND name='idx_subscriber_role_sync_audit_created_at_ms'",
      )
      .get();

    expect(removed).toBe(1);
    expect(syncAuditRepository.countAll()).toBe(0);
    expect(index.count).toBe(0);
  });

  test('falhas SQLITE_FULL em índices ausentes são identificadas sem interromper a inicialização', async () => {
    const failedIndexes = [
      'idx_lobbies_lobby_number',
      'idx_manual_sub_grants_discord_id',
    ];
    failedIndexes.forEach((indexName) => db.exec(`DROP INDEX ${indexName}`));
    const originalExec = db.exec.bind(db);
    const createIndexError = new Error('disk full');
    createIndexError.code = 'SQLITE_FULL';
    jest.spyOn(db, 'exec').mockImplementation((sql) => {
      if (failedIndexes.some((indexName) => String(sql).includes(`INDEX ${indexName}`))) {
        throw createIndexError;
      }
      return originalExec(sql);
    });
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(context.database.initDatabase()).resolves.toBeUndefined();

    failedIndexes.forEach((indexName) => {
      expect(warnSpy).toHaveBeenCalledWith(
        `Database migration warning: index creation failed name=${indexName} code=SQLITE_FULL`,
      );
    });
    expect(db.prepare('SELECT COUNT(1) AS count FROM subscriber_role_sync_audit').get().count).toBe(0);
    expect(db.pragma('quick_check', { simple: true })).toBe('ok');
  });

  test('cria normalmente índices ausentes quando há espaço', async () => {
    const indexesToCreate = [
      'idx_subscriber_role_sync_audit_created_at_ms',
      'idx_sub_role_reconciliation_runs_status',
    ];
    indexesToCreate.forEach((indexName) => db.exec(`DROP INDEX ${indexName}`));

    await context.database.initDatabase();

    indexesToCreate.forEach((indexName) => {
      const index = db
        .prepare("SELECT COUNT(1) AS count FROM sqlite_master WHERE type='index' AND name = ?")
        .get(indexName);
      expect(index.count).toBe(1);
    });
  });

  test('propaga erros de operações essenciais fora da criação de índices', async () => {
    const essentialError = new Error('essential database migration failed');
    const originalExec = db.exec.bind(db);
    jest.spyOn(db, 'exec').mockImplementation((sql) => {
      if (String(sql).includes('CREATE TABLE IF NOT EXISTS users')) {
        throw essentialError;
      }
      return originalExec(sql);
    });

    await expect(context.database.initDatabase()).rejects.toBe(essentialError);
  });

  test('não modifica fontes de elegibilidade SUB nem a idempotência dos webhooks', () => {
    db.prepare(
      `INSERT INTO kick_accounts (discord_id, kick_user_id, kick_username, linked_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?)`,
    ).run('discord-linked', 'kick-user', 'kick-name', NOW_MS, NOW_MS);
    db.prepare(
      `INSERT INTO kick_subscriptions (
        broadcaster_user_id, kick_user_id, kick_username, subscription_type,
        started_at_ms, expires_at_ms, last_event_message_id, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('broadcaster', 'kick-user', 'kick-name', 'monthly', NOW_MS, NOW_MS + DAY_MS, 'event-sub', NOW_MS);
    db.prepare(
      `INSERT INTO manual_sub_grants (
        discord_id, granted_by_discord_id, reason, granted_at_ms
      ) VALUES (?, ?, ?, ?)`,
    ).run('discord-manual', 'admin', 'test', NOW_MS);
    db.prepare(
      `INSERT INTO kick_webhook_events (
        event_message_id, event_subscription_id, event_type, event_version,
        event_timestamp, received_at_ms, processed_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('event-id', 'event-sub', 'subscription.created', '1', '2026-12-17T12:00:00Z', NOW_MS, NOW_MS);

    const preservedTables = [
      'kick_accounts',
      'kick_subscriptions',
      'manual_sub_grants',
      'kick_webhook_events',
    ];
    const before = preservedTables.map((tableName) =>
      db.prepare(`SELECT COUNT(1) AS count FROM ${tableName}`).get().count,
    );

    syncAuditRepository.deleteExpired(NOW_MS - 15 * DAY_MS, NOW_MS - 90 * DAY_MS);
    runsRepository.deleteOlderThan(NOW_MS - 90 * DAY_MS);

    const after = preservedTables.map((tableName) =>
      db.prepare(`SELECT COUNT(1) AS count FROM ${tableName}`).get().count,
    );
    expect(after).toEqual(before);
  });
});

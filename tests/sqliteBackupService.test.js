const fs = require('fs');
const path = require('path');

const { createTestContext, getDb } = require('./helpers/testDatabase');

describe('sqliteBackupService', () => {
  let context;
  let sqliteBackupService;

  beforeEach(async () => {
    jest.resetModules();
    context = await createTestContext();
    sqliteBackupService = require('../src/services/sqliteBackupService');
  });

  afterEach(async () => {
    if (context) {
      await context.cleanup();
    }
  });

  async function createValidBackupFiles(db, backupDirectory, fileNames) {
    fs.mkdirSync(backupDirectory, { recursive: true });
    for (const fileName of fileNames) {
      await db.backup(path.join(backupDirectory, fileName));
    }
  }

  function createBackupService(backupDirectory, options = {}) {
    return sqliteBackupService.createSqliteBackupService({
      config: {
        databasePath: options.databasePath || context.databasePath,
        sqliteBackupDirectory: backupDirectory,
        sqliteBackupRetentionCount: 2,
      },
      sqliteClient: options.sqliteClient || context.sqliteClient,
      now: options.now,
      logger: options.logger,
    });
  }

  test('cria backup consistente com nome seguro e integrity_check ok', async () => {
    const db = getDb(context.sqliteClient);
    db.prepare(
      `INSERT INTO users (discord_id, username, created_at_ms) VALUES (?, ?, ?)`,
    ).run('user-1', 'User 1', Date.now());

    const result = await sqliteBackupService.createBackup({ triggerType: 'test' });

    expect(result.success).toBe(true);
    expect(result.fileName).toMatch(/^database-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.sqlite$/);
    expect(fs.existsSync(result.path)).toBe(true);
    expect(result.integrityResult).toBe('ok');
    expect(Number(result.sizeBytes)).toBeGreaterThan(0);

    const validation = sqliteBackupService.validateBackup(result.path);
    expect(validation.success).toBe(true);
    expect(validation.integrityResult).toBe('ok');
  });

  test('backup de banco vazio também é válido', async () => {
    const result = await sqliteBackupService.createBackup({ triggerType: 'test_empty' });
    expect(result.success).toBe(true);

    const validation = sqliteBackupService.validateBackup(result.path);
    expect(validation.success).toBe(true);
  });

  test('concorrência: apenas um backup prossegue', async () => {
    let resolveBackup;
    let pendingTargetPath;
    const backupPromise = new Promise((resolve) => {
      resolveBackup = resolve;
    });

    const fakeDb = {
      backup: jest.fn((targetPath) => {
        pendingTargetPath = targetPath;
        return backupPromise;
      }),
    };

    const service = sqliteBackupService.createSqliteBackupService({
      config: {
        databasePath: context.databasePath,
        sqliteBackupDirectory: path.join(context.tempDir, 'backups-concurrency'),
        sqliteBackupRetentionCount: 2,
      },
      sqliteClient: {
        getDatabase: () => fakeDb,
      },
    });

    const first = service.createBackup({ triggerType: 'first' });
    const second = await service.createBackup({ triggerType: 'second' });

    expect(second.success).toBe(false);
    expect(second.errorCode).toBe('BACKUP_ALREADY_RUNNING');

    fs.copyFileSync(context.databasePath, pendingTargetPath);
    resolveBackup();
    const firstResult = await first;
    expect(firstResult.success).toBe(true);
  });

  test('falha de backup não altera banco original e limpa temporário', async () => {
    const sqliteService = sqliteBackupService.createSqliteBackupService({
      config: {
        databasePath: context.databasePath,
        sqliteBackupDirectory: path.join(context.tempDir, 'backups-failure'),
        sqliteBackupRetentionCount: 2,
      },
      sqliteClient: {
        getDatabase: () => ({
          backup: jest.fn(() => {
            throw Object.assign(new Error('boom'), { code: 'BOOM_BACKUP' });
          }),
        }),
      },
    });

    const result = await sqliteService.createBackup({ triggerType: 'failure' });
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('BOOM_BACKUP');

    const backupDir = path.join(context.tempDir, 'backups-failure');
    const files = fs.existsSync(backupDir) ? fs.readdirSync(backupDir) : [];
    expect(files.some((name) => name.endsWith('.tmp'))).toBe(false);

    const db = getDb(context.sqliteClient);
    const row = db.prepare('SELECT COUNT(1) AS c FROM users').get();
    expect(row.c).toBeGreaterThanOrEqual(0);
  });

  test('sete backups válidos mantêm somente os dois mais recentes e preservam nomes inválidos e pre-restore', async () => {
    const backupDir = path.join(context.tempDir, 'backups-retention');
    const db = getDb(context.sqliteClient);
    const previousNames = Array.from({ length: 6 }, (_, index) => {
      return `database-2000-01-${String(index + 1).padStart(2, '0')}_08-15-00.sqlite`;
    });
    await createValidBackupFiles(db, backupDir, previousNames);

    previousNames.forEach((fileName, index) => {
      const mtime = new Date(Date.UTC(2030, 0, 6 - index));
      fs.utimesSync(path.join(backupDir, fileName), mtime, mtime);
    });

    const invalidNames = [
      'database-invalid.sqlite',
      'database-2000-02-30_08-15-00.sqlite',
      'pre-restore-database-2000-01-01_08-15-00.sqlite',
      'readme.txt',
    ];
    for (const fileName of invalidNames) {
      fs.writeFileSync(path.join(backupDir, fileName), 'preserve');
    }

    const service = createBackupService(backupDir, {
      now: () => Date.UTC(2040, 0, 1),
    });

    expect(service.listBackupFiles().map((backup) => backup.fileName)).toEqual([...previousNames].reverse());

    const result = await service.createBackup({ triggerType: 'retention_test' });

    expect(result.success).toBe(true);
    expect(result.retentionResult).toEqual({
      success: true,
      removedCount: 5,
      scannedCount: 7,
      retainedCount: 2,
    });
    expect(fs.existsSync(result.path)).toBe(true);
    expect(fs.existsSync(path.join(backupDir, previousNames[5]))).toBe(true);
    expect(service.listBackupFiles().map((backup) => backup.fileName)).toEqual([
      result.fileName,
      previousNames[5],
    ]);
    for (const fileName of invalidNames) {
      expect(fs.existsSync(path.join(backupDir, fileName))).toBe(true);
    }
  });

  test('preserva o banco principal, WAL e SHM durante retenção', async () => {
    const backupDir = path.join(context.tempDir, 'backups-protected-files');
    const mainDatabaseName = 'database-1999-12-31_23-59-59.sqlite';
    const mainDatabasePath = path.join(backupDir, mainDatabaseName);
    const otherBackupNames = [
      'database-2000-01-01_08-15-00.sqlite',
      'database-2000-01-02_08-15-00.sqlite',
      'database-2000-01-03_08-15-00.sqlite',
    ];
    await createValidBackupFiles(getDb(context.sqliteClient), backupDir, [
      mainDatabaseName,
      ...otherBackupNames,
    ]);

    const walPath = `${mainDatabasePath}-wal`;
    const shmPath = `${mainDatabasePath}-shm`;
    fs.writeFileSync(walPath, 'wal sentinel');
    fs.writeFileSync(shmPath, 'shm sentinel');

    const service = createBackupService(backupDir, {
      databasePath: mainDatabasePath,
      now: () => Date.UTC(2040, 0, 1),
    });
    const result = await service.createBackup({ triggerType: 'protected_files_test' });

    expect(result.success).toBe(true);
    expect(result.retentionResult.success).toBe(true);
    expect(result.retentionResult.scannedCount).toBe(4);
    expect(fs.existsSync(mainDatabasePath)).toBe(true);
    expect(fs.existsSync(walPath)).toBe(true);
    expect(fs.existsSync(shmPath)).toBe(true);
  });

  test('falha na criação do backup não executa retenção nem remove backups existentes', async () => {
    const backupDir = path.join(context.tempDir, 'backups-create-failure');
    const db = getDb(context.sqliteClient);
    const existingNames = [
      'database-2000-01-01_08-15-00.sqlite',
      'database-2000-01-02_08-15-00.sqlite',
      'database-2000-01-03_08-15-00.sqlite',
    ];
    await createValidBackupFiles(db, backupDir, existingNames);

    const service = createBackupService(backupDir, {
      sqliteClient: {
        getDatabase: () => ({
          backup: jest.fn(() => {
            throw Object.assign(new Error('backup failed'), { code: 'BACKUP_FAILED_TEST' });
          }),
        }),
      },
    });

    const result = await service.createBackup({ triggerType: 'failure_retention_test' });

    expect(result.success).toBe(false);
    expect(result.retentionResult).toBeUndefined();
    for (const fileName of existingNames) {
      expect(fs.existsSync(path.join(backupDir, fileName))).toBe(true);
    }
  });

  test('falha na validação do novo backup impede retenção', async () => {
    const backupDir = path.join(context.tempDir, 'backups-new-validation-failure');
    const existingNames = [
      'database-2000-01-01_08-15-00.sqlite',
      'database-2000-01-02_08-15-00.sqlite',
      'database-2000-01-03_08-15-00.sqlite',
    ];
    await createValidBackupFiles(getDb(context.sqliteClient), backupDir, existingNames);

    const service = createBackupService(backupDir, {
      sqliteClient: {
        getDatabase: () => ({
          backup: jest.fn(async (targetPath) => {
            fs.writeFileSync(targetPath, 'not a sqlite database');
          }),
        }),
      },
    });

    const result = await service.createBackup({ triggerType: 'new_validation_failure_test' });

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('SQLITE_NOTADB');
    expect(result.retentionResult).toBeUndefined();
    expect(fs.existsSync(result.path)).toBe(false);
    for (const fileName of existingNames) {
      expect(fs.existsSync(path.join(backupDir, fileName))).toBe(true);
    }
    expect(fs.readdirSync(backupDir).some((fileName) => fileName.endsWith('.tmp'))).toBe(false);
  });

  test('falha ao listar backups não provoca exclusões', async () => {
    const backupDir = path.join(context.tempDir, 'backups-list-failure');
    const db = getDb(context.sqliteClient);
    const existingNames = [
      'database-2000-01-01_08-15-00.sqlite',
      'database-2000-01-02_08-15-00.sqlite',
      'database-2000-01-03_08-15-00.sqlite',
    ];
    await createValidBackupFiles(db, backupDir, existingNames);

    const service = createBackupService(backupDir, {
      now: () => Date.UTC(2040, 0, 1),
    });
    const originalReaddir = fs.readdirSync;
    const readdirSpy = jest.spyOn(fs, 'readdirSync').mockImplementation((directoryPath, options) => {
      if (path.resolve(directoryPath) === path.resolve(backupDir)) {
        throw Object.assign(new Error('listing failed'), { code: 'LIST_FAILED_TEST' });
      }
      return originalReaddir(directoryPath, options);
    });

    const result = await service.createBackup({ triggerType: 'list_failure_test' });
    readdirSpy.mockRestore();

    expect(result.success).toBe(true);
    expect(result.retentionResult.success).toBe(false);
    expect(result.retentionResult.errorCode).toBe('LIST_FAILED_TEST');
    for (const fileName of existingNames) {
      expect(fs.existsSync(path.join(backupDir, fileName))).toBe(true);
    }
    expect(fs.existsSync(result.path)).toBe(true);
  });

  test('falha ao validar qualquer backup impede todas as exclusões', async () => {
    const backupDir = path.join(context.tempDir, 'backups-validation-failure');
    const db = getDb(context.sqliteClient);
    const existingNames = [
      'database-2000-01-01_08-15-00.sqlite',
      'database-2000-01-02_08-15-00.sqlite',
    ];
    await createValidBackupFiles(db, backupDir, existingNames);
    const corruptName = 'database-2000-01-03_08-15-00.sqlite';
    fs.writeFileSync(path.join(backupDir, corruptName), 'not a sqlite database');

    const service = createBackupService(backupDir, {
      now: () => Date.UTC(2040, 0, 1),
    });
    const result = await service.createBackup({ triggerType: 'validation_failure_test' });

    expect(result.success).toBe(true);
    expect(result.retentionResult.success).toBe(false);
    expect(result.retentionResult.errorCode).toBe('SQLITE_NOTADB');
    for (const fileName of [...existingNames, corruptName]) {
      expect(fs.existsSync(path.join(backupDir, fileName))).toBe(true);
    }
    expect(fs.existsSync(result.path)).toBe(true);
  });

  test('falha parcial de exclusão mantém os dois backups retidos', async () => {
    const backupDir = path.join(context.tempDir, 'backups-delete-failure');
    const db = getDb(context.sqliteClient);
    const existingNames = Array.from({ length: 5 }, (_, index) => {
      return `database-2000-01-${String(index + 1).padStart(2, '0')}_08-15-00.sqlite`;
    });
    await createValidBackupFiles(db, backupDir, existingNames);

    const service = createBackupService(backupDir, {
      now: () => Date.UTC(2040, 0, 1),
    });
    const originalUnlink = fs.unlinkSync;
    const failingFile = path.join(backupDir, existingNames[1]);
    const unlinkSpy = jest.spyOn(fs, 'unlinkSync').mockImplementation((filePath) => {
      if (path.resolve(filePath) === path.resolve(failingFile)) {
        throw Object.assign(new Error('delete failed'), { code: 'DELETE_FAILED_TEST' });
      }
      return originalUnlink(filePath);
    });

    const result = await service.createBackup({ triggerType: 'delete_failure_test' });
    unlinkSpy.mockRestore();

    expect(result.success).toBe(true);
    expect(result.retentionResult.success).toBe(false);
    expect(result.retentionResult.removedCount).toBe(1);
    expect(result.retentionResult.errorCode).toBe('DELETE_FAILED_TEST');
    expect(fs.existsSync(path.join(backupDir, existingNames[0]))).toBe(false);
    expect(fs.existsSync(path.join(backupDir, existingNames[1]))).toBe(true);
    expect(fs.existsSync(path.join(backupDir, existingNames[4]))).toBe(true);
    expect(fs.existsSync(result.path)).toBe(true);
  });

  test('preserva um único backup válido anterior e o novo backup', async () => {
    const backupDir = path.join(context.tempDir, 'backups-single');
    const existingName = 'database-2000-01-01_08-15-00.sqlite';
    await createValidBackupFiles(getDb(context.sqliteClient), backupDir, [existingName]);

    const service = createBackupService(backupDir, {
      now: () => Date.UTC(2040, 0, 1),
    });
    const result = await service.createBackup({ triggerType: 'single_backup_test' });

    expect(result.success).toBe(true);
    expect(result.retentionResult.success).toBe(true);
    expect(result.retentionResult.removedCount).toBe(0);
    expect(fs.existsSync(path.join(backupDir, existingName))).toBe(true);
    expect(fs.existsSync(result.path)).toBe(true);
  });

  test('auditoria registra sucesso e falha sem vazar dados', async () => {
    const success = await sqliteBackupService.createBackup({ triggerType: 'audit_success' });
    expect(success.success).toBe(true);

    const failService = sqliteBackupService.createSqliteBackupService({
      config: {
        databasePath: context.databasePath,
        sqliteBackupDirectory: path.join(context.tempDir, 'backups-audit-failure'),
        sqliteBackupRetentionCount: 2,
      },
      sqliteClient: {
        getDatabase: () => ({
          backup: jest.fn(() => {
            throw Object.assign(new Error('forced-failure'), { code: 'FORCED_FAILURE' });
          }),
        }),
      },
    });

    await failService.createBackup({ triggerType: 'audit_failure' });

    const db = getDb(context.sqliteClient);
    const rows = db
      .prepare(
        `SELECT trigger_type, result, error_code, file_name
         FROM app_sqlite_backup_runs
         ORDER BY id DESC
         LIMIT 4`,
      )
      .all();

    expect(rows.some((row) => row.result === 'ok')).toBe(true);
    expect(rows.some((row) => row.result === 'failed')).toBe(true);
    expect(rows.every((row) => !String(row.file_name || '').includes('users'))).toBe(true);
  });
});

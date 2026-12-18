const config = require('../config');
const lifecycleService = require('./applicationLifecycleService');
const adminCommandAuditLogsRepository = require('../database/adminCommandAuditLogsRepository');
const subscriberRoleSyncAuditRepository = require('../database/subscriberRoleSyncAuditRepository');
const subscriberRoleReconciliationRunsRepository = require('../database/subscriberRoleReconciliationRunsRepository');

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const SUBSCRIBER_NO_CHANGE_RETENTION_DAYS = 15;
const SUBSCRIBER_OPERATIONAL_RETENTION_DAYS = 90;
const FAILURE_CODE = 'ADMIN_AUDIT_RETENTION_FAILED';
const SUBSCRIBER_RETENTION_FAILURE_CODE = 'SUBSCRIBER_AUDIT_RETENTION_FAILED';

function nowMs() {
  return Date.now();
}

function createAdminAuditRetentionScheduler(options = {}) {
  const cfg = options.config || config;
  const lifecycle = options.lifecycleService || lifecycleService;
  const repository = options.adminCommandAuditLogsRepository || adminCommandAuditLogsRepository;
  const subscriberSyncAuditRepository =
    options.subscriberRoleSyncAuditRepository || subscriberRoleSyncAuditRepository;
  const reconciliationRunsRepository =
    options.subscriberRoleReconciliationRunsRepository || subscriberRoleReconciliationRunsRepository;
  const logger = options.logger || console;
  const now = options.now || nowMs;

  let started = false;
  let stopped = false;
  let timer = null;
  let cleanupPromise = null;

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function computeCutoffMs(referenceMs = now()) {
    const retentionDays = Number(cfg.adminAuditRetentionDays);
    return Math.trunc(referenceMs - retentionDays * ONE_DAY_MS);
  }

  async function runCleanupOnce() {
    if (cleanupPromise) {
      return cleanupPromise;
    }

    cleanupPromise = (async () => {
      let referenceMs;
      try {
        const currentTime = now();
        referenceMs =
          Number.isSafeInteger(currentTime) && currentTime >= 0 ? currentTime : Number.NaN;
      } catch {
        referenceMs = Number.NaN;
      }

      const adminResult = runCleanup('Admin audit retention', FAILURE_CODE, () =>
        repository.deleteOlderThan(computeCutoffMs(referenceMs)),
      );

      const unchangedCutoffMs =
        referenceMs - SUBSCRIBER_NO_CHANGE_RETENTION_DAYS * ONE_DAY_MS;
      const operationalCutoffMs =
        referenceMs - SUBSCRIBER_OPERATIONAL_RETENTION_DAYS * ONE_DAY_MS;

      const syncAuditResult = runCleanup(
        'Subscriber audit retention',
        SUBSCRIBER_RETENTION_FAILURE_CODE,
        () => {
          if (!Number.isSafeInteger(referenceMs) || referenceMs < 0) {
            throw new Error('Invalid retention reference timestamp.');
          }
          return subscriberSyncAuditRepository.deleteExpired(
            unchangedCutoffMs,
            operationalCutoffMs,
          );
        },
      );

      const reconciliationResult = runCleanup(
        'Subscriber reconciliation retention',
        SUBSCRIBER_RETENTION_FAILURE_CODE,
        () => reconciliationRunsRepository.deleteOlderThan(operationalCutoffMs),
      );

      return {
        ok: adminResult.ok && syncAuditResult.ok && reconciliationResult.ok,
        removed: adminResult.ok ? adminResult.removed : 0,
        subscriberSyncAuditsRemoved: syncAuditResult.ok ? syncAuditResult.removed : 0,
        reconciliationRunsRemoved: reconciliationResult.ok ? reconciliationResult.removed : 0,
      };
    })();

    try {
      return await cleanupPromise;
    } finally {
      cleanupPromise = null;
    }
  }

  function runCleanup(label, failureCode, cleanup) {
    try {
      const removed = cleanup();
      if (typeof logger?.info === 'function') {
        logger.info(`${label} cleaned removed=${removed}`);
      }
      return { ok: true, removed: Number(removed) || 0 };
    } catch {
      if (typeof logger?.warn === 'function') {
        logger.warn(`${label} failed code=${failureCode}`);
      }
      return { ok: false, removed: 0, code: failureCode };
    }
  }

  function scheduleNextRun(delayMs = ONE_DAY_MS) {
    clearTimer();

    if (stopped || lifecycle.isShuttingDown()) {
      return;
    }

    const safeDelayMs = Math.max(1, Math.trunc(Number(delayMs) || ONE_DAY_MS));
    timer = setTimeout(() => {
      void runCycle();
    }, safeDelayMs);

    if (timer && typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  async function runCycle() {
    if (stopped || lifecycle.isShuttingDown()) {
      return;
    }

    await runCleanupOnce();

    if (!stopped && !lifecycle.isShuttingDown()) {
      scheduleNextRun(ONE_DAY_MS);
    }
  }

  async function start() {
    if (started) {
      return { started: false, reason: 'already_started' };
    }

    started = true;
    stopped = false;

    await runCleanupOnce();

    if (cfg.nodeEnv === 'test') {
      return { started: true, reason: 'test_environment_no_timer' };
    }

    if (!lifecycle.isShuttingDown()) {
      scheduleNextRun(ONE_DAY_MS);
    }

    return { started: true, reason: 'scheduled_next_daily', nextInMs: ONE_DAY_MS };
  }

  function stop() {
    if (stopped) {
      return { stopped: false, reason: 'already_stopped' };
    }

    stopped = true;
    clearTimer();
    return { stopped: true };
  }

  async function waitForIdle(timeoutMs) {
    if (!cleanupPromise) {
      return { waited: false, timeout: false };
    }

    let timerRef = null;
    const timeoutPromise = new Promise((resolve) => {
      const limitMs = Math.max(1, Math.trunc(Number(timeoutMs) || 1000));
      timerRef = setTimeout(() => resolve({ waited: true, timeout: true }), limitMs);
      if (timerRef && typeof timerRef.unref === 'function') {
        timerRef.unref();
      }
    });

    const completionPromise = cleanupPromise.then(() => ({ waited: true, timeout: false }));
    const result = await Promise.race([completionPromise, timeoutPromise]);
    if (timerRef) {
      clearTimeout(timerRef);
    }

    return result;
  }

  function getStatus() {
    return {
      started,
      stopped,
      timerActive: Boolean(timer),
      runningCleanup: Boolean(cleanupPromise),
      retentionDays: Number(cfg.adminAuditRetentionDays),
    };
  }

  function _resetForTests() {
    clearTimer();
    started = false;
    stopped = false;
    cleanupPromise = null;
  }

  return {
    start,
    stop,
    waitForIdle,
    getStatus,
    computeCutoffMs,
    runCleanupOnce,
    _resetForTests,
  };
}

const defaultService = createAdminAuditRetentionScheduler();
defaultService.createAdminAuditRetentionScheduler = createAdminAuditRetentionScheduler;

module.exports = defaultService;

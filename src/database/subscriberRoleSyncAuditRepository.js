const { getDatabase } = require('./sqliteClient');
const { getTimestampMsRetentionBounds } = require('./timestampMsRetentionBounds');

function toNonEmptyString(value, fieldName) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Campo inválido: ${fieldName} é obrigatório.`);
  }
  return value.trim();
}

function toFlag(value, fieldName) {
  if (value === 0 || value === 1) {
    return value;
  }

  if (typeof value === 'boolean') {
    return value ? 1 : 0;
  }

  throw new Error(`Campo inválido: ${fieldName} deve ser booleano ou 0/1.`);
}

function toTimestampMs(value, fieldName) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Campo inválido: ${fieldName} deve ser timestamp em milissegundos.`);
  }
  return Math.trunc(parsed);
}

function toCutoffMs(value, fieldName) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Campo inválido: ${fieldName} deve ser timestamp seguro em milissegundos.`);
  }
  return value;
}

function register(entry) {
  if (!entry || typeof entry !== 'object') {
    throw new Error('Parâmetro inválido: entry é obrigatório.');
  }

  const db = getDatabase();

  const discordId = toNonEmptyString(entry.discordId, 'discordId');
  const eligible = toFlag(entry.eligible, 'eligible');
  const kickActive = toFlag(entry.kickActive, 'kickActive');
  const manualActive = toFlag(entry.manualActive, 'manualActive');
  const action = toNonEmptyString(entry.action, 'action');
  const result = toNonEmptyString(entry.result, 'result');
  const triggeredByDiscordId = toNonEmptyString(entry.triggeredByDiscordId, 'triggeredByDiscordId');
  const triggerType = toNonEmptyString(entry.triggerType, 'triggerType');
  const reason = toNonEmptyString(entry.reason, 'reason');
  const createdAtMs = toTimestampMs(entry.createdAtMs, 'createdAtMs');

  const insertResult = db.prepare(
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
  ).run(
    discordId,
    eligible,
    kickActive,
    manualActive,
    action,
    result,
    triggeredByDiscordId,
    triggerType,
    reason,
    createdAtMs,
  );

  return db.prepare(
    `SELECT id, discord_id, eligible, kick_active, manual_active, action, result, triggered_by_discord_id, trigger_type, reason, created_at_ms
     FROM subscriber_role_sync_audit
     WHERE id = ?`,
  ).get(insertResult.lastInsertRowid);
}

function deleteExpired(unchangedCutoffMs, relevantCutoffMs) {
  const unchangedCutoff = toCutoffMs(unchangedCutoffMs, 'unchangedCutoffMs');
  const relevantCutoff = toCutoffMs(relevantCutoffMs, 'relevantCutoffMs');
  if (relevantCutoff > unchangedCutoff) {
    throw new Error('Campo inválido: relevantCutoffMs deve ser anterior a unchangedCutoffMs.');
  }

  const timestampBounds = getTimestampMsRetentionBounds();
  const db = getDatabase();
  const result = db
    .prepare(
      `DELETE FROM subscriber_role_sync_audit
       WHERE typeof(created_at_ms) = 'integer'
         AND created_at_ms BETWEEN ? AND ?
         AND (
           (
             created_at_ms < ?
             AND action = 'already_correct'
             AND result IN ('already_absent', 'already_present')
           )
           OR (
             created_at_ms < ?
             AND (
               (action = 'role_added' AND result = 'role_added')
               OR (action = 'role_removed' AND result = 'role_removed')
               OR (
                 action = 'not_altered'
                 AND result IN (
                   'eligibility_unavailable',
                   'eligibility_error',
                   'invalid_discord_id',
                   'guild_not_found',
                   'role_not_found',
                   'member_not_found',
                   'removal_blocked_discovery_incomplete',
                   'missing_manage_roles',
                   'role_not_editable',
                   'hierarchy_error',
                   'member_not_manageable',
                   'discord_api_error'
                 )
               )
             )
           )
         )`,
    )
    .run(
      timestampBounds.minMs,
      timestampBounds.maxMs,
      unchangedCutoff,
      relevantCutoff,
    );

  return Number(result && result.changes) || 0;
}

function countAll() {
  const db = getDatabase();
  return db.prepare('SELECT COUNT(1) AS count FROM subscriber_role_sync_audit').get().count;
}

function findLatest() {
  const db = getDatabase();
  return (
    db
      .prepare(
        `SELECT id, discord_id, eligible, kick_active, manual_active, action, result, triggered_by_discord_id, trigger_type, reason, created_at_ms
         FROM subscriber_role_sync_audit
         ORDER BY created_at_ms DESC, id DESC
         LIMIT 1`,
      )
      .get() || null
  );
}

module.exports = {
  register,
  deleteExpired,
  countAll,
  findLatest,
};

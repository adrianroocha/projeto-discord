const MIN_PLAUSIBLE_TIMESTAMP_MS = Date.UTC(2000, 0, 1);
const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

function getTimestampMsRetentionBounds(referenceMs = Date.now()) {
  if (!Number.isSafeInteger(referenceMs) || referenceMs < MIN_PLAUSIBLE_TIMESTAMP_MS) {
    throw new Error('Campo inválido: referenceMs deve ser timestamp plausível em milissegundos.');
  }

  const maxMs = referenceMs + MAX_CLOCK_SKEW_MS;
  if (!Number.isSafeInteger(maxMs)) {
    throw new Error('Campo inválido: limite máximo de timestamp não é seguro.');
  }

  return {
    minMs: MIN_PLAUSIBLE_TIMESTAMP_MS,
    maxMs,
  };
}

module.exports = {
  getTimestampMsRetentionBounds,
};

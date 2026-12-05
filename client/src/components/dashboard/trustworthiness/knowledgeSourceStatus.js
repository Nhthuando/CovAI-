/**
 * Pure display helpers for Chatbot Evaluation business document statuses.
 */

/**
 * Extracts a safe error detail string from a knowledge source record.
 * @param {Record<string, any> | null | undefined} source
 * @returns {string}
 */
export function getKnowledgeSourceErrorMessage(source) {
  if (!source || typeof source !== 'object') return '';
  const raw = source.safeError || source.errorMessage || source.provenance?.message;
  return typeof raw === 'string' ? raw.slice(0, 500) : '';
}

/**
 * Normalizes backend knowledge source status values (including ERROR and FAILED)
 * to consistent UI badge state and label metadata.
 * @param {Record<string, any> | null | undefined} source
 * @returns {{ state: 'READY'|'FAILED'|'PROCESSING', label: string, variant: 'success'|'danger'|'info', isReady: boolean, isFailed: boolean, isProcessing: boolean, errorMessage: string }}
 */
export function getKnowledgeSourceStatusMeta(source) {
  const status = String(source?.status || '').toUpperCase();
  if (status === 'READY') {
    return {
      state: 'READY',
      label: 'Ready',
      variant: 'success',
      isReady: true,
      isFailed: false,
      isProcessing: false,
      errorMessage: '',
    };
  }
  if (status === 'FAILED' || status === 'ERROR') {
    return {
      state: 'FAILED',
      label: 'Failed',
      variant: 'danger',
      isReady: false,
      isFailed: true,
      isProcessing: false,
      errorMessage: getKnowledgeSourceErrorMessage(source),
    };
  }
  return {
    state: 'PROCESSING',
    label: 'Processing…',
    variant: 'info',
    isReady: false,
    isFailed: false,
    isProcessing: true,
    errorMessage: '',
  };
}

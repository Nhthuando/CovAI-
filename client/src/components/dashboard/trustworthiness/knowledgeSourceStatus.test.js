import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getKnowledgeSourceErrorMessage,
  getKnowledgeSourceStatusMeta,
} from './knowledgeSourceStatus.js';

test('TC_TUI_20: ERROR and FAILED knowledge sources both render Failed with error details', () => {
  const workerErrorMeta = getKnowledgeSourceStatusMeta({
    id: 'src-csv-1',
    name: 'refund-policy.csv',
    status: 'ERROR',
    provenance: {
      errorCode: 'UNSUPPORTED_SOURCE',
      message: 'Use TXT, Markdown, DOCX, JSON, YAML, text PDF or a source file',
    },
  });
  assert.equal(workerErrorMeta.label, 'Failed');
  assert.equal(workerErrorMeta.variant, 'danger');
  assert.equal(workerErrorMeta.isFailed, true);
  assert.equal(workerErrorMeta.isProcessing, false);
  assert.equal(
    workerErrorMeta.errorMessage,
    'Use TXT, Markdown, DOCX, JSON, YAML, text PDF or a source file',
  );

  const failedMeta = getKnowledgeSourceStatusMeta({
    id: 'src-csv-2',
    name: 'legacy.csv',
    status: 'FAILED',
    errorMessage: 'Unsupported format',
  });
  assert.equal(failedMeta.label, 'Failed');
  assert.equal(failedMeta.isFailed, true);
  assert.equal(getKnowledgeSourceErrorMessage({ safeError: 'Safe text' }), 'Safe text');
});

test('TC_TUI_19: READY and PROCESSING/QUEUED sources map to Ready and Processing…', () => {
  const readyMeta = getKnowledgeSourceStatusMeta({ status: 'READY' });
  assert.equal(readyMeta.label, 'Ready');
  assert.equal(readyMeta.variant, 'success');
  assert.equal(readyMeta.isReady, true);
  assert.equal(readyMeta.isProcessing, false);

  const processingMeta = getKnowledgeSourceStatusMeta({ status: 'PROCESSING' });
  assert.equal(processingMeta.label, 'Processing…');
  assert.equal(processingMeta.variant, 'info');
  assert.equal(processingMeta.isProcessing, true);

  const queuedMeta = getKnowledgeSourceStatusMeta({ status: 'QUEUED' });
  assert.equal(queuedMeta.label, 'Processing…');
  assert.equal(queuedMeta.isProcessing, true);
});

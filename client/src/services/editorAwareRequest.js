import { authAwareFetch } from '../lib/authSession.js';

const COVERAGE_EDITOR_FLUSH_GRACE_MS = 2500;
const ASYNC_JOB_SUBMISSION_RE = /(?:\/generate-tests|\/suggest-testcase(?:-all)?|\/ai\/generate-integration-test)/i;

export async function prepareEditorRequest(url, options = {}) {
  const method = String(options.method || 'GET').toUpperCase();
  if (method !== 'POST' || !/(?:run|analysis|generate|suggest|optimize|improvements|mutations|assessments|calculate|refresh|cfg\/build)/i.test(url) || /chat|ai-context/.test(url)) return options;
  const { flushMatchingEditors } = await import('../lib/editor/editorModelRegistry');
  const flushPromise = flushMatchingEditors(url);
  // Coverage admission must not remain invisible behind a long collaborative
  // editor flush. Give active saves a short grace period, then let the server
  // create the durable job while the editor provider finishes in the background.
  // The promise is observed so a late sync failure never becomes unhandled.
  flushPromise.catch(error => {
    console.warn('[EditorAwareRequest] Editor flush did not finish before coverage admission:', error?.message || error);
  });
  // These endpoints only admit a durable background job. Waiting for every
  // collaborative editor update makes the Job Queue look idle for 15-60s.
  // The saved snapshot remains the worker source of truth; late sync failures
  // are still observed by the catch handler above.
  if (ASYNC_JOB_SUBMISSION_RE.test(url)) return options;
  const isCoverageRun = /\/coverage\/[^/]+\/(?:unit|integration|system)\/run/i.test(url);
  if (isCoverageRun) {
    await Promise.race([
      flushPromise,
      new Promise(resolve => setTimeout(resolve, COVERAGE_EDITOR_FLUSH_GRACE_MS)),
    ]);
  } else {
    await flushPromise;
  }
  return options;
}
export async function editorAwareFetch(url, options) {
  const prepared = await prepareEditorRequest(String(url), options);
  return authAwareFetch(fetch, url, prepared);
}

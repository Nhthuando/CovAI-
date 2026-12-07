/**
 * @file projectOperationConcurrency.js
 * @description Domain classification and revision non-interference guards allowing
 *   Unit, Integration, System test execution and AI test generation to run in parallel
 *   on the same project without stepping on each other, while preserving strict
 *   OPERATION_STALE / SNAPSHOT_CHANGED protection when canonical source files change.
 */

export const BENIGN_TEST_ARTIFACT_OP_TYPES = Object.freeze([
  'AI_TESTS',
  'APPLY_UNIT_SUGGESTION',
  'INTEGRATION_WRITE',
  'SYSTEM_TEST_IMPROVEMENT',
  'SYSTEM_TEST_GENERATION_APPLY',
]);

const RUNNER_OR_READ_OP_TYPES = new Set([
  'RUN_TESTS',
  'RUN_VITEST_TESTS',
  'VITEST_COVERAGE',
  'COVERAGE',
  'SUPERTEST_COVERAGE',
  'INSTALL_DEPS',
  'SYSTEM_TEST_ANALYSIS',
  'CYPRESS_SYSTEM_TEST',
  'CYPRESS_SYSTEM_COVERAGE',
  'PLAYWRIGHT_SYSTEM_TEST',
  'PLAYWRIGHT_SYSTEM_COVERAGE',
  'SYSTEM_TEST_ASSESSMENT',
  'SYSTEM_TEST_MUTATION',
  'ANALYSIS',
  'BUILD_CFG',
  'PERFORMANCE_ANALYSIS',
  'CODE_HYGIENE',
  'QUALITY_ANALYSIS',
  'SECURITY_ANALYSIS',
  'AI_SUGGEST',
]);

const parseInputObject = (raw) => {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
};

/**
 * Resolves the testing pillar/domain ('UNIT' | 'INTEGRATION' | 'SYSTEM' | 'ANALYSIS' | 'OTHER')
 * for a given operation type and input payload.
 */
export const resolveOperationTestDomain = (type, input = {}) => {
  const normalizedInput = parseInputObject(input);
  const mode = String(normalizedInput.mode || '').toUpperCase().trim();

  if (type === 'AI_TESTS') {
    if (mode === 'INTEGRATION_GENERATION') return 'INTEGRATION';
    if (['PLAYWRIGHT_E2E', 'PLAYWRIGHT', 'CYPRESS'].includes(mode)) return 'SYSTEM';
    return 'UNIT';
  }

  if (type === 'PARSE_COVERAGE') {
    if (mode === 'INTEGRATION_SCAN_APIS') return 'INTEGRATION';
    if (mode === 'SYSTEM_SCAN_SCREENS') return 'SYSTEM';
    return 'UNIT';
  }

  if (
    [
      'RUN_TESTS',
      'RUN_VITEST_TESTS',
      'VITEST_COVERAGE',
      'COVERAGE',
      'UNIT_TEST_SUGGEST',
      'UNIT_TEST_APPLY',
      'APPLY_UNIT_SUGGESTION',
      'VALIDATE_UNIT_DRAFT',
    ].includes(type)
  ) {
    return 'UNIT';
  }

  if (['SUPERTEST_COVERAGE', 'INSTALL_DEPS', 'INTEGRATION_WRITE'].includes(type)) {
    return 'INTEGRATION';
  }

  if (
    [
      'SYSTEM_TEST_ANALYSIS',
      'CYPRESS_SYSTEM_TEST',
      'CYPRESS_SYSTEM_COVERAGE',
      'PLAYWRIGHT_SYSTEM_TEST',
      'PLAYWRIGHT_SYSTEM_COVERAGE',
      'SYSTEM_TEST_ASSESSMENT',
      'SYSTEM_TEST_IMPROVEMENT',
      'SYSTEM_TEST_MUTATION',
      'SYSTEM_TEST_GENERATION_APPLY',
      'AI_SYSTEM_DRAFT',
    ].includes(type)
  ) {
    return 'SYSTEM';
  }

  if (
    [
      'ANALYSIS',
      'BUILD_CFG',
      'PERFORMANCE_ANALYSIS',
      'CODE_HYGIENE',
      'QUALITY_ANALYSIS',
      'SECURITY_ANALYSIS',
      'AI_SUGGEST',
    ].includes(type)
  ) {
    return 'ANALYSIS';
  }

  return 'OTHER';
};

/**
 * Determines whether two active operations of the same `type` on the same snapshot
 * conflict with each other. `AI_TESTS` is multiplexed across UNIT, INTEGRATION, and
 * SYSTEM modes, so distinct domains can safely run in parallel.
 */
export const areSameTypeOperationsIncompatible = (type, activeInput, incomingInput) => {
  if (type === 'AI_TESTS' || type === 'PARSE_COVERAGE') {
    return (
      resolveOperationTestDomain(type, activeInput) ===
      resolveOperationTestDomain(type, incomingInput)
    );
  }
  return true;
};

/**
 * Returns true strictly when `relativePath` is an isolated test file or inside a
 * dedicated test directory — never canonical source files, manifests, secrets, or `.git`.
 */
export const isTestArtifactOnlyPath = (relativePath) => {
  if (!relativePath || typeof relativePath !== 'string') return false;
  const normalized = relativePath.replaceAll('\\', '/').replace(/^\/+/, '');
  if (!normalized || normalized.startsWith('.git/') || normalized === '.git') return false;

  const base = normalized.split('/').pop() || '';
  if (
    /^(?:package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|tsconfig.*\.json|\.env(?:\..*)?)$/i.test(
      base,
    )
  ) {
    return false;
  }

  if (/\.(?:test|spec|cy|e2e)\.[cm]?[jt]sx?$/i.test(base)) {
    return true;
  }

  if (
    /(?:^|\/)(?:__tests__|__ai_tests__|cypress|playwright|e2e|tests)(?:\/|$)/i.test(
      normalized,
    )
  ) {
    return true;
  }

  return false;
};

/**
 * Checks whether every workspace revision increment in `(fromRevision, toRevision]`
 * is contiguously accounted for by completed non-interfering test-artifact operations
 * (such as AI test generation or test application in another pillar), with zero
 * canonical source edits, human file mutations, or overlapping file writes.
 */
export const canAdvanceAcrossBenignTestRevisions = async ({
  db,
  projectId,
  fromRevision,
  toRevision,
  consumerType,
  consumerInput = {},
  candidateChangedPaths = [],
}) => {
  if (fromRevision === toRevision) return true;
  if (
    !Number.isSafeInteger(fromRevision) ||
    !Number.isSafeInteger(toRevision) ||
    toRevision < fromRevision ||
    !projectId ||
    typeof db?.projectOperation?.findMany !== 'function'
  ) {
    return false;
  }

  const completedOps = await db.projectOperation.findMany({
    where: {
      projectId,
      status: 'SUCCESS',
      type: { in: [...BENIGN_TEST_ARTIFACT_OP_TYPES] },
    },
    select: {
      id: true,
      type: true,
      inputJson: true,
      capturedWorkspaceRevision: true,
      resultJson: true,
    },
  });

  if (!Array.isArray(completedOps) || completedOps.length === 0) {
    return false;
  }

  const consumerDomain = resolveOperationTestDomain(consumerType, consumerInput);
  const consumerIsRunnerOrRead = RUNNER_OR_READ_OP_TYPES.has(consumerType);
  const candidateSet = new Set(
    (candidateChangedPaths || []).map((p) => String(p).replaceAll('\\', '/')),
  );

  const validSteps = [];
  for (const op of completedOps) {
    const res = op?.resultJson && typeof op.resultJson === 'object' ? op.resultJson : null;
    if (!res || !Number.isSafeInteger(res.workspaceRevision)) continue;

    const baseRev = Number.isSafeInteger(res.baseWorkspaceRevision)
      ? res.baseWorkspaceRevision
      : op.capturedWorkspaceRevision;
    const nextRev = res.workspaceRevision;
    if (!Number.isSafeInteger(baseRev) || nextRev <= baseRev) continue;
    if (nextRev <= fromRevision || baseRev >= toRevision) continue;

    const changedPaths = Array.isArray(res.changedPaths) ? res.changedPaths : [];
    if (!changedPaths.every(isTestArtifactOnlyPath)) {
      continue;
    }

    if (
      candidateSet.size > 0 &&
      changedPaths.some((p) => candidateSet.has(String(p).replaceAll('\\', '/')))
    ) {
      continue;
    }

    const producerDomain = resolveOperationTestDomain(op.type, op.inputJson);
    const nonInterferingDomain =
      (producerDomain !== 'OTHER' &&
        consumerDomain !== 'OTHER' &&
        producerDomain !== consumerDomain) ||
      (consumerIsRunnerOrRead && op.type === 'AI_TESTS');

    if (!nonInterferingDomain) {
      continue;
    }

    validSteps.push({ baseRev, nextRev });
  }

  let cursor = fromRevision;
  const used = new Set();
  while (cursor < toRevision) {
    const stepIndex = validSteps.findIndex(
      (s, idx) => !used.has(idx) && s.baseRev === cursor && s.nextRev <= toRevision,
    );
    if (stepIndex === -1) {
      return false;
    }
    used.add(stepIndex);
    cursor = validSteps[stepIndex].nextRev;
  }

  return cursor === toRevision;
};

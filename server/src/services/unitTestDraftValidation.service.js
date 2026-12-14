import { withPreparedProjectWorkspace } from './projectWorkspacePreparation.service.js';

/** Run drafts in an operation copy. Validation never publishes files, coverage DB
 * rows or active versions. Missing env is returned as a blocker, not guessed. */
export async function validateUnitTestDraft({ projectId, snapshotId, userId, workspaceRevision, suggestions, refineDrafts = null }) {
    const { applyUnitTestSuggestion } = await import('./applyTestSuggestion.service.js');
    try {
        const operationInput = {
            count: Array.isArray(suggestions) ? suggestions.length : 0,
            files: (suggestions || []).map(item => ({
                sourceFile: item?.sourceFile || item?.targetSourceFile || null,
                testFile: item?.testFile || item?.targetTestFile || null,
                framework: item?.framework || null,
            })),
        };
        const result = await withPreparedProjectWorkspace({ projectId, snapshotId, userId, capability: 'ai.use',
            expectedWorkspaceRevision: workspaceRevision, type: 'VALIDATE_UNIT_DRAFT', publish: false, input: operationInput },
        () => applyUnitTestSuggestion({ projectId, snapshotId, userId, suggestions, validationOnly: true, refineDrafts }));
        return { status: result.success ? 'VERIFIED_DRAFT' : result.status, draftCoverage: result.success ? result.newCoverage : null,
            perFileResults: result.success ? (result.perFileResults || null) : null,
            rawTotals: result.success ? (result.rawTotals || null) : null,
            testResults: result.testResults || null,
            measuredGain: result.success && result.newCoverage ? Object.fromEntries(Object.entries(result.newCoverage).map(([key,value]) => [key,value - (result.previousCoverage?.[key] || 0)])) : null,
            coverageGoalStatus: result.coverageGoalStatus || 'UNAVAILABLE', runId: result.runId,
            validationState: result.success ? 'BATCH_VERIFIED' : result.status,
            stopReason: result.refinement?.stopReason, message: result.message, environment: result.environment,
            expectationRepairs: (result.appliedSuggestions || []).flatMap(item => item.expectationRepairs || []),
            inputContractRepairs: (result.appliedSuggestions || []).flatMap(item => item.inputContractRepairs || []),
            baseline:result.baseline,
            qualityGate: result.qualityGate,
            removedTests: result.removedTests || [], preExistingFailures: result.preExistingFailures || [],
            failedFiles: (result.appliedSuggestions || []).filter(item => item.status === 'FAILED')
                .map(item => ({ testFile: item.testFile, error: item.error })),
            files: result.validatedFiles || [] };
    } catch (error) {
        return { status: 'UNVERIFIED', measuredGain: null, coverageGoalStatus: 'UNAVAILABLE', message: error.message,
            ...(error.code === 'SOURCE_INTEGRITY_FAILED' ? { code: error.code, sourceIntegrity: error.details } : {}) };
    }
}

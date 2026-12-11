import { ServiceError } from '../utils/serviceError.js';

// Both execution modes remain supported for backwards compatibility. System Test
// defaults to the browser/frontend flow; the real-backend flow is opt-in for
// existing suites that explicitly carry executionMode: "full".
export const requireFullStackMode = (mode = 'frontend') => {
    const normalized = String(mode || 'frontend').toLowerCase().trim();
    if (!['frontend', 'full'].includes(normalized)) {
        throw new ServiceError("System Test execution mode must be 'frontend' or 'full'.", 400, 'SYSTEM_EXECUTION_MODE_INVALID');
    }
    return normalized;
};

const normalizePath = value => String(value || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();

const sameFile = (left, right) => {
    const a = normalizePath(left);
    const b = normalizePath(right);
    return Boolean(a && b) && (a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`));
};

/**
 * True when every failure of this run was already there before the generated tests were published.
 * A run without any reported failure is not explained (the runner itself failed), so it returns false.
 *
 * @param {Array<{title: string, testFile: string, status: string, isSuiteLevelFailure?: boolean}>} scenarios
 * @param {Array<{testFile: string, tests: string[]}>} knownFailures
 */
export function onlyKnownFailures(scenarios = [], knownFailures = []) {
    const failures = scenarios.filter(item => item.isSuiteLevelFailure || String(item.status || '').toLowerCase() === 'failed');
    return failures.length > 0 && failures.every(failure => knownFailures.some(known => {
        if (!sameFile(failure.testFile, known.testFile)) return false;
        const tests = known.tests || [];
        if (tests.length === 0) return true;
        return !failure.isSuiteLevelFailure
            && tests.some(name => name === failure.title || name.endsWith(` ${failure.title}`));
    }));
}

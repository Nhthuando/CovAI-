import { parse } from '@babel/parser';

const TEST_NAMES = new Set(['it', 'test', 'fit', 'xit', 'xtest']);
const SUITE_NAMES = new Set(['describe', 'fdescribe', 'xdescribe', 'suite']);

/** it(), it.only(), it.each(rows)(), it.each`table`() all resolve to their base identifier. */
const baseCallee = node => {
    let current = node;
    let parameterized = false;
    while (current) {
        if (current.type === 'Identifier') return { name: current.name, parameterized };
        if (current.type === 'MemberExpression') {
            if (current.property?.name === 'each' || current.property?.name === 'for') parameterized = true;
            current = current.object;
        } else if (current.type === 'CallExpression') current = current.callee;
        else if (current.type === 'TaggedTemplateExpression') current = current.tag;
        else return null;
    }
    return null;
};

const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Pattern matching the runtime title, or null when the title cannot be known from the source. */
const titlePattern = (argument, parameterized) => {
    if (argument?.type === 'TemplateLiteral') {
        return argument.quasis.map(part => escapeRegex(part.value.cooked ?? '')).join('[\\s\\S]*');
    }
    if (argument?.type !== 'StringLiteral') return null;
    if (!parameterized) return escapeRegex(argument.value);
    return argument.value.split(/%[psdifjoOc#$%]|\$[\w.#]+/).map(escapeRegex).join('[\\s\\S]*');
};

/**
 * Removes the generated tests that failed and keeps the ones that passed.
 * Never touches a test that already existed (`protectedTitles`), and returns null when any failure
 * cannot be mapped to exactly removable source, so the caller can fall back to dropping the file.
 *
 * @param {string} code
 * @param {Array<{ancestorTitles?: string[], title: string}>} failures
 * @param {Set<string>} [protectedTitles] full titles of the tests that existed before
 * @returns {{code: string, removed: string[]} | null}
 */
export function removeFailedTests(code, failures, protectedTitles = new Set()) {
    if (!failures.length) return null;
    const ast = parse(code, {
        sourceType: 'unambiguous', plugins: ['typescript', 'jsx'],
        allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true,
    });
    const tests = [];
    const suites = [];
    const visit = (node, ancestors) => {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'ExpressionStatement' && node.expression?.type === 'CallExpression') {
            const call = node.expression;
            const callee = baseCallee(call.callee);
            const block = callee && call.arguments.some(arg => /FunctionExpression$/.test(arg?.type || ''));
            if (block && TEST_NAMES.has(callee.name)) {
                tests.push({ node, ancestors, pattern: titlePattern(call.arguments[0], callee.parameterized) });
                return;
            }
            if (block && SUITE_NAMES.has(callee.name)) {
                const suite = { node, pattern: titlePattern(call.arguments[0], callee.parameterized) };
                suites.push(suite);
                for (const argument of call.arguments) visit(argument.body, [...ancestors, suite]);
                return;
            }
        }
        for (const [key, value] of Object.entries(node)) {
            if (key === 'loc' || key.endsWith('Comments')) continue;
            if (Array.isArray(value)) value.forEach(child => child?.type && visit(child, ancestors));
            else if (value?.type) visit(value, ancestors);
        }
    };
    visit(ast.program, []);

    const matches = (test, failure) => {
        const titles = [...(failure.ancestorTitles || []), failure.title];
        const patterns = [...test.ancestors.map(suite => suite.pattern), test.pattern];
        return titles.length === patterns.length &&
            patterns.every((pattern, index) => pattern !== null && new RegExp(`^${pattern}$`).test(titles[index]));
    };
    const dropped = new Set();
    const removed = [];
    for (const failure of failures) {
        const fullTitle = [...(failure.ancestorTitles || []), failure.title].join(' ');
        const found = tests.filter(test => matches(test, failure));
        if (!found.length || protectedTitles.has(fullTitle)) return null;
        found.forEach(test => dropped.add(test));
        removed.push(fullTitle);
    }
    const kept = tests.filter(test => !dropped.has(test));
    if (!kept.length) return null;

    // A suite left without tests is removed as a whole; nested ranges collapse into the outer one.
    const ranges = [...dropped].map(test => test.node);
    for (const suite of suites) {
        const inside = tests.filter(test => test.ancestors.includes(suite));
        if (inside.length && inside.every(test => dropped.has(test))) ranges.push(suite.node);
    }
    const outer = ranges.filter(range => !ranges.some(other =>
        other !== range && other.start <= range.start && other.end >= range.end));
    let pruned = code;
    for (const { start, end } of outer.sort((a, b) => b.start - a.start)) {
        const lineStart = code.lastIndexOf('\n', start - 1) + 1;
        const from = code.slice(lineStart, start).trim() ? start : lineStart;
        const trailing = /^[\t ]*(?:\r\n|\n|\r)/.exec(code.slice(end));
        pruned = pruned.slice(0, from) + pruned.slice(end + (trailing?.[0].length || 0));
    }
    return { code: pruned, removed };
}

const normalizedPath = value => String(value || '').replaceAll('\\', '/').toLowerCase();

/** The runner's suite entry for a workspace-relative test file. */
export const suiteForFile = (results, testFile) => (results?.testResults || []).find(suite =>
    normalizedPath(suite.name || suite.testFilePath).endsWith(`/${normalizedPath(testFile)}`));

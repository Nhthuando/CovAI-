import path from 'node:path';
import { createHash } from 'node:crypto';
import generateModule from '@babel/generator';
import { parseJavaScriptCode } from './babelParser.service.js';
import { existingTestContractsPreserved } from './unitTestVerification.service.js';
import { ServiceError } from '../utils/serviceError.js';

const generate = generateModule.default || generateModule;
export const testContentHash = content => createHash('sha256').update(content).digest('hex');

// Only generated candidates pass through this cleanup. Existing files and direct
// Apply requests retain the strict composition guard below. AST comment ranges
// avoid altering directive text in strings, snapshots or template literals.
export function removeGeneratedNoCheckDirective(code, testFile = '') {
    const parsed = parseJavaScriptCode(code, {filePath: testFile});
    if (!parsed.success) return code;
    const comments = (parsed.ast.comments || []).filter(comment =>
        comment.type === 'CommentLine' && /^\s*@ts-nocheck\b/.test(comment.value));
    let result = code;
    for (const comment of comments.sort((a,b) => b.start - a.start)) {
        result = result.slice(0,comment.start) + result.slice(comment.end);
    }
    return result;
}
const signature = node => JSON.stringify(node, (key, value) => {
    if (['start','end','loc','extra','leadingComments','trailingComments','innerComments'].includes(key)) return undefined;
    return typeof value === 'bigint' ? `${value}n` : value;
});

const normalizeModuleSpecifier = (spec, testFile = '') => {
    if (!spec || typeof spec !== 'string') return '';
    let clean = spec.replace(/\\/g, '/').replace(/\.[cm]?[jt]sx?$/, '');
    if (testFile && (clean.startsWith('.') || clean.startsWith('/'))) {
        const testDir = path.dirname(testFile).replace(/\\/g, '/');
        clean = path.posix.normalize(path.posix.join(testDir, clean));
    }
    return clean;
};

const sameModule = (a, b, testFile = '') => {
    if (a === b) return true;
    if (!a || !b) return false;
    const normA = normalizeModuleSpecifier(a, testFile);
    const normB = normalizeModuleSpecifier(b, testFile);
    if (normA === normB) return true;
    return normA.replace(/^\.\//, '') === normB.replace(/^\.\//, '');
};

function unwrapExpression(node) {
    let curr = node;
    while (curr && (curr.type === 'TSAsExpression' || curr.type === 'TSTypeAssertion' || curr.type === 'TypeCastExpression' || curr.type === 'ParenthesizedExpression')) {
        curr = curr.expression;
    }
    return curr;
}

function extractRequireInfo(node) {
    const unwrapped = unwrapExpression(node);
    if (!unwrapped || typeof unwrapped !== 'object') return null;
    if (unwrapped.type === 'CallExpression' && unwrapped.callee?.type === 'Identifier' && unwrapped.callee.name === 'require' && unwrapped.arguments?.[0]?.type === 'StringLiteral') {
        return { source: unwrapped.arguments[0].value, member: null };
    }
    if (unwrapped.type === 'MemberExpression') {
        const base = extractRequireInfo(unwrapped.object);
        if (base) {
            const propName = unwrapped.property?.name || (unwrapped.property?.type === 'StringLiteral' ? unwrapped.property.value : null);
            return {
                source: base.source,
                member: base.member ? `${base.member}.${propName}` : propName
            };
        }
    }
    return null;
}

function isImportOrRequireStatement(node) {
    if (!node) return false;
    if (node.type === 'ImportDeclaration') return true;
    if (node.type === 'VariableDeclaration') {
        return (node.declarations || []).some(decl => extractRequireInfo(decl.init) !== null);
    }
    if (node.type === 'ExpressionStatement' && node.expression?.type === 'CallExpression') {
        const unwrapped = unwrapExpression(node.expression);
        const callee = unwrapped.callee;
        if (callee?.type === 'Identifier' && callee.name === 'require') return true;
        let obj = callee;
        while (obj?.type === 'MemberExpression') obj = obj.object;
        if (['jest', 'vi'].includes(obj?.name)) return true;
    }
    return false;
}

function containsTest(node) {
    if (!node || typeof node !== 'object') return false;
    if (node.type === 'CallExpression') {
        let callee = node.callee;
        while (['MemberExpression','CallExpression'].includes(callee?.type)) callee = callee.object || callee.callee;
        if (['test','it','fit','xit','xtest'].includes(callee?.name)) return true;
    }
    return Object.entries(node).some(([key,value]) => !['loc','comments','tokens'].includes(key) && (Array.isArray(value) ? value.some(containsTest) : containsTest(value)));
}
function declaration(statement) {
    const call = statement?.type === 'ExpressionStatement' && statement.expression;
    if (call?.type !== 'CallExpression') return null;
    let callee = call.callee;
    while (callee?.type === 'MemberExpression') callee = callee.object;
    if (!['describe','test','it','xit','xtest'].includes(callee?.name) || call.arguments[0]?.type !== 'StringLiteral') return null;
    const callback = call.arguments.find(arg => ['ArrowFunctionExpression','FunctionExpression'].includes(arg.type));
    return { type: callee.name === 'describe' ? 'suite' : 'test', name: call.arguments[0].value, callback, call };
}

export function applyTestRepairEdits(original, repairs = []) {
    let content = original;
    let boundary = original.length;
    for (const edit of [...repairs].sort((a,b) => b.start - a.start)) {
        if (!Number.isInteger(edit.start) || !Number.isInteger(edit.end) || edit.start < 0 || edit.end > boundary || edit.start >= edit.end ||
            typeof edit.replacement !== 'string' || testContentHash(original.slice(edit.start,edit.end)) !== edit.beforeHash) throw new Error('Stale or overlapping test repair. Regenerate and review the proposal.');
        content = content.slice(0,edit.start) + edit.replacement + content.slice(edit.end);
        boundary = edit.start;
    }
    return content;
}

// A batch or refinement may assemble the same additions in several passes.
// Allow different separators at insertion boundaries, while matching every
// byte of the original file and each approved addition in order.
function matchesReviewedLayout(original, insertions, reviewed) {
    const parts = [];
    let previous = 0;
    for (const [position, additions] of insertions) {
        parts.push(original.slice(previous, position), ...additions);
        previous = position;
    }
    parts.push(original.slice(previous));

    let cursor = 0;
    const whitespace = /[ \t\r\n]*/y;
    for (const [index, part] of parts.entries()) {
        if (index > 0) {
            whitespace.lastIndex = cursor;
            const run = whitespace.exec(reviewed)[0];
            const prefix = /^[ \t\r\n]*/.exec(part)[0];
            if (part === prefix && index < parts.length - 1) {
                const offset = run.indexOf(part);
                if (offset < 0) return false;
                cursor += offset;
            } else {
                if (!run.endsWith(prefix)) return false;
                cursor += run.length - prefix.length;
            }
        }
        if (!reviewed.startsWith(part, cursor)) return false;
        cursor += part.length;
    }
    return cursor === reviewed.length;
}

// Later passes of one generation may place an added mock or helper elsewhere. The reviewed file is
// equivalent when it holds exactly the same statements and comments, with the original ones in order.
function differsOnlyInAdditionOrder(original, assembled, reviewed, testFile) {
    const [base, left, right] = [original, assembled, reviewed].map(code => parseJavaScriptCode(code, { filePath: testFile }));
    if (!base.success || !left.success || !right.success) return false;
    const statements = parsed => [...(parsed.ast.program.directives || []), ...parsed.ast.program.body].map(signature);
    const comments = parsed => (parsed.ast.comments || []).map(comment => comment.value.trim()).sort();
    const sameList = (a, b) => a.length === b.length && a.every((item, index) => item === b[index]);
    const originals = new Set(statements(base));
    const [a, b] = [statements(left), statements(right)];
    return sameList([...a].sort(), [...b].sort())
        && sameList(a.filter(item => originals.has(item)), b.filter(item => originals.has(item)))
        && sameList(comments(left), comments(right));
}

/** Preserve the original bytes and insert only novel declarations. A model's
 * purported full file is evidence for additions, never replacement authority. */
export function assembleUnitTestCandidate({ original = '', proposed = '', testFile = '', repairs = [], strictRepairs = false, preserveReviewedLayout = false }) {
    const repaired = applyTestRepairEdits(original, repairs);
    const base = parseJavaScriptCode(repaired, { filePath: testFile });
    const next = parseJavaScriptCode(proposed, { filePath: testFile });
    if (!base.success || !next.success) throw new Error('Test syntax must be repaired explicitly before composing this proposal.');
    const disablesChecking = ast => ast.comments?.some(comment => comment.type === 'CommentLine' && /^\s*@ts-nocheck\b/.test(comment.value));
    if (!disablesChecking(base.ast) && disablesChecking(next.ast)) throw new ServiceError('A test proposal must not introduce @ts-nocheck. Repair the actual TypeScript issue.',422,'INVALID_TEST_PROPOSAL');
    if (!original.trim()) return { schemaVersion:3,testFile,content: proposed, baseHash: testContentHash(original), candidateHash: testContentHash(proposed), additions: [], repairs, needsReview: [] };
    const inserts = new Map();
    const additions = [];
    const needsReview = [];
    const inlinePositions = new Set();
    const eol = original.includes('\r\n') ? '\r\n' : '\n';
    const add = (position,text) => inserts.set(position,[...(inserts.get(position) || []),text.replace(/\r?\n/g,eol)]);
    const addInline = (position, text) => {
        inlinePositions.add(position);
        inserts.set(position, [...(inserts.get(position) || []), text]);
    };

    const originalBindings = new Map();
    const existingCjsDestructures = new Map();

    for (const node of base.ast.program.body) {
        if (node.type === 'ImportDeclaration') {
            for (const spec of node.specifiers) {
                const importedName = spec.type === 'ImportDefaultSpecifier' ? 'default' : (spec.type === 'ImportNamespaceSpecifier' ? '*' : (spec.imported?.name || spec.imported?.value));
                originalBindings.set(spec.local.name, {
                    source: node.source.value,
                    spec: signature(spec),
                    isRequire: false,
                    importedName,
                    localName: spec.local.name,
                    node
                });
            }
        } else if (node.type === 'VariableDeclaration') {
            for (const decl of node.declarations || []) {
                const reqInfo = extractRequireInfo(decl.init);
                if (reqInfo) {
                    if (decl.id.type === 'ObjectPattern') {
                        const propList = [];
                        for (const prop of decl.id.properties || []) {
                            if (prop.type === 'ObjectProperty') {
                                const localName = prop.value?.name || (prop.value?.type === 'AssignmentPattern' ? prop.value.left?.name : null) || prop.key?.name;
                                const importedName = prop.key?.name || prop.key?.value;
                                if (localName) {
                                    originalBindings.set(localName, {
                                        source: reqInfo.source,
                                        member: reqInfo.member,
                                        spec: signature(prop),
                                        isRequire: true,
                                        isDestructure: true,
                                        importedName,
                                        localName,
                                        declarationNode: node,
                                        declaratorNode: decl,
                                        propertyNode: prop
                                    });
                                    propList.push({ prop, localName, importedName });
                                }
                            }
                        }
                        if (propList.length > 0 && !reqInfo.member) {
                            existingCjsDestructures.set(reqInfo.source, {
                                declarationNode: node,
                                declaratorNode: decl,
                                properties: propList,
                                objectPattern: decl.id
                            });
                        }
                    } else if (decl.id.type === 'Identifier') {
                        originalBindings.set(decl.id.name, {
                            source: reqInfo.source,
                            member: reqInfo.member,
                            spec: signature(decl.id),
                            isRequire: true,
                            isDestructure: false,
                            importedName: reqInfo.member || 'default',
                            localName: decl.id.name,
                            declarationNode: node,
                            declaratorNode: decl
                        });
                    }
                }
            }
        }
    }

    const isBaseCommonJs = base.ast.program.body.some(n => n.type === 'VariableDeclaration' && (n.declarations || []).some(d => extractRequireInfo(d.init) !== null)) && !base.ast.program.body.some(n => n.type === 'ImportDeclaration');
    const importBlockPosition = base.ast.program.body.find(n => !isImportOrRequireStatement(n))?.start ?? repaired.length;

    function merge(oldStatements, statements, position, parents = []) {
        const known = new Set(oldStatements.map(signature));
        const names = new Map();
        for (const node of oldStatements) {
            const info = declaration(node);
            if (info) { const key = `${info.type}:${info.name}`; names.set(key,[...(names.get(key)||[]),{node,...info}]); }
        }
        for (const node of statements) {
            if (known.has(signature(node))) continue;
            if (node.type === 'ImportDeclaration') {
                const missing = [];
                for (const spec of node.specifiers) {
                    const localName = spec.local.name;
                    const importedName = spec.type === 'ImportDefaultSpecifier' ? 'default' : (spec.type === 'ImportNamespaceSpecifier' ? '*' : (spec.imported?.name || spec.imported?.value));
                    const existing = originalBindings.get(localName);
                    if (!existing) {
                        missing.push(spec);
                        originalBindings.set(localName, { source: node.source.value, spec: signature(spec), isRequire: false, importedName, localName });
                    } else {
                        const moduleMatches = sameModule(existing.source, node.source.value, testFile);
                        const specMatches = existing.spec === signature(spec) || (existing.importedName && existing.importedName === importedName);
                        if (!moduleMatches || !specMatches) {
                            console.warn(`[unitTestChangeSet] Note: Reusing existing import binding '${localName}' for '${node.source.value}'.`);
                        }
                    }
                }
                if (missing.length || !node.specifiers.length) {
                    if (isBaseCommonJs) {
                        const cjsEntry = [...existingCjsDestructures.entries()].find(([mod]) => sameModule(mod, node.source.value, testFile))?.[1];
                        const namedSpecs = missing.filter(s => s.type === 'ImportSpecifier');
                        const defaultSpec = missing.find(s => s.type === 'ImportDefaultSpecifier');
                        if (namedSpecs.length > 0 && cjsEntry && cjsEntry.properties.length > 0) {
                            const lastProp = cjsEntry.properties[cjsEntry.properties.length - 1].prop;
                            const newPropsText = namedSpecs.map(s => s.imported.name === s.local.name ? s.local.name : `${s.imported.name}: ${s.local.name}`).join(', ');
                            addInline(lastProp.end, `, ${newPropsText}`);
                            for (const s of namedSpecs) {
                                cjsEntry.properties.push({ prop: { end: lastProp.end }, localName: s.local.name, importedName: s.imported.name });
                            }
                        } else if (namedSpecs.length > 0) {
                            const newPropsText = namedSpecs.map(s => s.imported.name === s.local.name ? s.local.name : `${s.imported.name}: ${s.local.name}`).join(', ');
                            add(importBlockPosition, `const { ${newPropsText} } = require('${node.source.value}');`);
                        }
                        if (defaultSpec) {
                            add(importBlockPosition, `const ${defaultSpec.local.name} = require('${node.source.value}');`);
                        }
                        if (!node.specifiers.length) {
                            add(importBlockPosition, `require('${node.source.value}');`);
                        }
                    } else {
                        add(importBlockPosition, generate({ ...node, specifiers: missing }).code);
                    }
                }
                continue;
            }

            if (node.type === 'VariableDeclaration') {
                const reqDecls = (node.declarations || []).map(decl => ({ decl, reqInfo: extractRequireInfo(decl.init) })).filter(item => item.reqInfo !== null);
                if (reqDecls.length > 0) {
                    for (const { decl, reqInfo } of reqDecls) {
                        if (decl.id.type === 'ObjectPattern') {
                            const missingProps = [];
                            for (const prop of decl.id.properties || []) {
                                if (prop.type === 'ObjectProperty') {
                                    const localName = prop.value?.name || (prop.value?.type === 'AssignmentPattern' ? prop.value.left?.name : null) || prop.key?.name;
                                    const importedName = prop.key?.name || prop.key?.value;
                                    const existing = originalBindings.get(localName);
                                    if (!existing) {
                                        missingProps.push({ prop, localName, importedName });
                                        originalBindings.set(localName, {
                                            source: reqInfo.source,
                                            member: reqInfo.member,
                                            spec: signature(prop),
                                            isRequire: true,
                                            isDestructure: true,
                                            importedName,
                                            localName
                                        });
                                    } else {
                                        const moduleMatches = sameModule(existing.source, reqInfo.source, testFile);
                                        const propMatches = existing.importedName ? existing.importedName === importedName : existing.spec === signature(prop);
                                        if (moduleMatches && propMatches) {
                                            // Safely reuse existing binding, do not add redundant declaration
                                        } else {
                                            console.warn(`[unitTestChangeSet] Note: Reusing existing require binding '${localName}' for '${reqInfo.source}'.`);
                                        }
                                    }
                                }
                            }
                            if (missingProps.length > 0) {
                                const cjsEntry = [...existingCjsDestructures.entries()].find(([mod]) => sameModule(mod, reqInfo.source, testFile))?.[1];
                                if (cjsEntry && cjsEntry.properties.length > 0) {
                                    const lastProp = cjsEntry.properties[cjsEntry.properties.length - 1].prop;
                                    const newPropsText = missingProps.map(m => generate(m.prop).code).join(', ');
                                    addInline(lastProp.end, `, ${newPropsText}`);
                                    for (const m of missingProps) {
                                        cjsEntry.properties.push({ prop: { end: lastProp.end }, localName: m.localName, importedName: m.importedName });
                                    }
                                } else {
                                    const newPropsText = missingProps.map(m => generate(m.prop).code).join(', ');
                                    const newStmt = `const { ${newPropsText} } = require('${reqInfo.source}');`;
                                    add(importBlockPosition, newStmt);
                                    existingCjsDestructures.set(reqInfo.source, {
                                        properties: missingProps.map(m => ({ prop: m.prop, localName: m.localName, importedName: m.importedName }))
                                    });
                                }
                            }
                        } else if (decl.id.type === 'Identifier') {
                            const localName = decl.id.name;
                            const existing = originalBindings.get(localName);
                            if (!existing) {
                                originalBindings.set(localName, {
                                    source: reqInfo.source,
                                    member: reqInfo.member,
                                    spec: signature(decl.id),
                                    isRequire: true,
                                    isDestructure: false,
                                    importedName: reqInfo.member || 'default',
                                    localName
                                });
                                add(importBlockPosition, generate({ type: 'VariableDeclaration', kind: node.kind || 'const', declarations: [decl] }).code);
                            } else {
                                const moduleMatches = sameModule(existing.source, reqInfo.source, testFile);
                                if (!moduleMatches) {
                                    console.warn(`[unitTestChangeSet] Note: Reusing existing require binding '${localName}' for '${reqInfo.source}'.`);
                                }
                            }
                        }
                    }
                    continue;
                }
            }

            const info = declaration(node);
            const matches = info && names.get(`${info.type}:${info.name}`);
            if (info?.type === 'suite' && !containsTest(info.callback?.body)) {
                needsReview.push({type:'ADD_TEST',testName:[...parents,info.name].join(' '),reason:'The proposed suite contains no executable test cases.'});
                continue;
            }
            if (matches?.length) {
                if (matches.length !== 1 || info.type === 'test') {
                    const testName = [...parents,info.name].join(' ');
                    if (strictRepairs || !repairs.some(repair => repair.testName === testName)) needsReview.push({type:'REPAIR_TEST',testName,reason:'An existing case differs. Preserve it until a baseline failure and contract justify a scoped repair.'});
                    continue;
                }
                const existing = matches[0];
                if (existing.callback?.body.type !== 'BlockStatement' || info.callback?.body.type !== 'BlockStatement' || signature(existing.call.callee) !== signature(info.call.callee)) throw new Error('Ambiguous suite modification. Preserve the original suite and review this proposal.');
                merge(existing.callback.body.body,info.callback.body.body,existing.callback.body.end - 1,[...parents,info.name]);
                continue;
            }
            if (!info) {
                const collectPatternNames = (pat, out = []) => {
                    if (!pat || typeof pat !== 'object') return out;
                    if (pat.type === 'Identifier' && pat.name) out.push(pat.name);
                    else if (pat.type === 'AssignmentPattern') collectPatternNames(pat.left, out);
                    else if (pat.type === 'RestElement') collectPatternNames(pat.argument, out);
                    else if (pat.type === 'ObjectPattern') {
                        for (const p of pat.properties || []) {
                            if (p.type === 'ObjectProperty') collectPatternNames(p.value || p.key, out);
                            else if (p.type === 'RestElement') collectPatternNames(p.argument, out);
                        }
                    } else if (pat.type === 'ArrayPattern') {
                        for (const el of pat.elements || []) collectPatternNames(el, out);
                    }
                    return out;
                };
                const extractStatementBindings = (stmt) => {
                    const out = [];
                    if (!stmt) return out;
                    if (stmt.id?.name) out.push(stmt.id.name);
                    for (const d of stmt.declarations || []) collectPatternNames(d.id, out);
                    return out;
                };
                const declaredNames = extractStatementBindings(node);
                const isAlreadyBound = (name) =>
                    (!parents.length && originalBindings.has(name)) ||
                    oldStatements.some(old => extractStatementBindings(old).includes(name));
                if (declaredNames.length > 0 && declaredNames.some(isAlreadyBound)) {
                    for (const nm of declaredNames) {
                        if (!parents.length && !originalBindings.has(nm)) {
                            originalBindings.set(nm, { source: null, spec: nm, isRequire: false, importedName: nm, localName: nm });
                        }
                    }
                    continue;
                }
                for (const nm of declaredNames) {
                    if (!parents.length) {
                        originalBindings.set(nm, { source: null, spec: nm, isRequire: false, importedName: nm, localName: nm });
                    }
                }
                if (parents.length && /^(?:before|after)(?:Each|All)$/.test(node.expression?.callee?.name || '')) continue;
            }
            const text = proposed.slice(node.start,node.end);
            add(position,text);
            additions.push({type:info?.type === 'test' || info?.type === 'suite' ? 'ADD_TEST' : 'ADD_SETUP',testName:info ? [...parents,info.name].join(' ') : null});
            known.add(signature(node));
        }
    }
    merge(base.ast.program.body,next.ast.program.body,repaired.length);
    let content = repaired;
    const insertions = [...inserts].sort((a,b) => a[0]-b[0]);
    if (preserveReviewedLayout && matchesReviewedLayout(repaired, insertions, proposed)) {
        content = proposed;
    } else {
        for (const [position, text] of insertions.reverse()) {
            if (inlinePositions.has(position)) {
                const cleanedInline = text.map(t => t.replace(/^,\s*/, '')).filter(Boolean).join(', ');
                content = content.slice(0, position) + (cleanedInline ? `, ${cleanedInline}` : '') + content.slice(position);
            } else {
                content = content.slice(0, position) + eol + text.join(eol + eol) + eol + content.slice(position);
            }
        }
        if (preserveReviewedLayout && content !== proposed && differsOnlyInAdditionOrder(repaired, content, proposed, testFile)) content = proposed;
    }
    if (!parseJavaScriptCode(content,{filePath:testFile}).success || !existingTestContractsPreserved(repaired,content)) throw new Error('The proposal changes existing test contracts outside the reviewed repair.');
    return {schemaVersion:3,testFile,content, baseHash:testContentHash(original), candidateHash:testContentHash(content), additions, repairs, needsReview };
}

function collectBoundPatternNames(pattern, out = []) {
    if (!pattern || typeof pattern !== 'object') return out;
    if (pattern.type === 'Identifier') {
        out.push(pattern.name);
    } else if (pattern.type === 'ObjectPattern') {
        for (const prop of pattern.properties || []) {
            if (prop.type === 'ObjectProperty') collectBoundPatternNames(prop.value, out);
            else if (prop.type === 'RestElement') collectBoundPatternNames(prop.argument, out);
        }
    } else if (pattern.type === 'ArrayPattern') {
        for (const el of pattern.elements || []) {
            if (el) collectBoundPatternNames(el, out);
        }
    } else if (pattern.type === 'AssignmentPattern') {
        collectBoundPatternNames(pattern.left, out);
    }
    return out;
}

function extractTopLevelUnstableMock(stmt, source, testFile = '') {
    if (stmt?.type !== 'ExpressionStatement') return null;
    const expr = stmt.expression?.type === 'AwaitExpression' ? stmt.expression.argument : stmt.expression;
    if (expr?.type !== 'CallExpression') return null;
    const callee = expr.callee;
    if (
        callee?.type === 'MemberExpression' &&
        callee.object?.type === 'Identifier' &&
        callee.object.name === 'jest' &&
        callee.property?.name === 'unstable_mockModule' &&
        expr.arguments?.[0]?.type === 'StringLiteral'
    ) {
        const spec = expr.arguments[0].value;
        return {
            spec,
            normSpec: normalizeModuleSpecifier(spec, testFile),
            callCode: source.slice(expr.start, expr.end),
            stmtCode: source.slice(stmt.start, stmt.end),
        };
    }
    return null;
}

function containsDynamicImportCall(node) {
    if (!node || typeof node !== 'object') return false;
    if (node.type === 'Import' || node.type === 'ImportExpression') return true;
    if (node.type === 'CallExpression' && node.callee?.type === 'Import') return true;
    for (const [k, v] of Object.entries(node)) {
        if (['loc', 'comments', 'leadingComments', 'trailingComments'].includes(k)) continue;
        if (Array.isArray(v)) {
            if (v.some(containsDynamicImportCall)) return true;
        } else if (v && typeof v === 'object' && containsDynamicImportCall(v)) {
            return true;
        }
    }
    return false;
}

function extractTopLevelDynamicImports(stmt, source) {
    if (stmt?.type !== 'VariableDeclaration') return [];
    const results = [];
    for (const decl of stmt.declarations || []) {
        if (!decl?.init || !containsDynamicImportCall(decl.init)) continue;
        const names = collectBoundPatternNames(decl.id, []);
        if (!names.length) continue;
        const idCode = source.slice(decl.id.start, decl.id.end);
        const initCode = source.slice(decl.init.start, decl.init.end);
        const assignCode = decl.id.type === 'ObjectPattern'
            ? `(${idCode} = ${initCode});`
            : `${idCode} = ${initCode};`;
        results.push({ names, assignCode });
    }
    return results;
}

/**
 * When augmenting an existing Native ESM Jest test file (`original` already calls
 * `jest.unstable_mockModule` + `await import(...)` at top-level), any newly added
 * `jest.unstable_mockModule(...)` calls appended after `original` will have no effect
 * on the already-evaluated module binding unless isolated inside the appended
 * `describe(...)` block via `beforeAll(async () => { jest.resetModules(); ... })`.
 *
 * This transformation preserves 100% of `original` bytes and existing test contracts
 * while giving newly appended suites a fresh module instance wired to expanded mocks.
 */
function nodeReferencesAnyName(node, nameSet) {
    if (!node || typeof node !== 'object' || !nameSet?.size) return false;
    if (node.type === 'Identifier') return nameSet.has(node.name);
    for (const [k, v] of Object.entries(node)) {
        if (['loc', 'comments', 'leadingComments', 'trailingComments', 'start', 'end'].includes(k)) continue;
        if (node.type === 'MemberExpression' && k === 'property' && !node.computed) continue;
        if ((node.type === 'ObjectProperty' || node.type === 'ObjectMethod') && k === 'key' && !node.computed) continue;
        if (Array.isArray(v)) {
            if (v.some(item => nodeReferencesAnyName(item, nameSet))) return true;
        } else if (v && typeof v === 'object' && nodeReferencesAnyName(v, nameSet)) {
            return true;
        }
    }
    return false;
}

export function isolateAppendedEsmMocksInProposal({ original = '', proposed = '', testFile = '' } = {}) {
    if (!original || !original.trim() || !proposed || !proposed.trim()) return proposed;
    if (!original.includes('unstable_mockModule') || !proposed.includes('unstable_mockModule')) return proposed;

    const baseParsed = parseJavaScriptCode(original, { filePath: testFile });
    const propParsed = parseJavaScriptCode(proposed, { filePath: testFile });
    if (!baseParsed.success || !propParsed.success) return proposed;

    const origMocks = baseParsed.ast.program.body
        .map(stmt => {
            const m = extractTopLevelUnstableMock(stmt, original, testFile);
            return m ? { ...m, start: stmt.start, end: stmt.end } : null;
        })
        .filter(Boolean);
    let lastOrigDynImportEnd = 0;
    const origDynImports = baseParsed.ast.program.body
        .flatMap(stmt => {
            const items = extractTopLevelDynamicImports(stmt, original);
            if (items.length) lastOrigDynImportEnd = Math.max(lastOrigDynImportEnd, stmt.end);
            return items;
        });
    if (!origMocks.length || !origDynImports.length) return proposed;

    // If proposed placed new tests inside a describe() with the exact same title as original,
    // rename the proposed describe() so assembleUnitTestCandidate creates a separate appended suite
    // instead of merging new tests into original's narrow-mock suite.
    const origSuiteNames = new Set(
        baseParsed.ast.program.body
            .map(declaration)
            .filter(d => d?.type === 'suite')
            .map(d => d.name),
    );
    const origTestSigs = new Set();
    const collectTestSigs = (stmts) => {
        for (const s of stmts || []) {
            const d = declaration(s);
            if (d?.type === 'test') origTestSigs.add(`${d.name}:${signature(d.callback)}`);
            else if (d?.type === 'suite' && d.callback?.body?.body) collectTestSigs(d.callback.body.body);
        }
    };
    collectTestSigs(baseParsed.ast.program.body);

    let adjustedProposed = proposed;
    const renameEdits = [];
    for (const stmt of propParsed.ast.program.body) {
        const d = declaration(stmt);
        if (d?.type === 'suite' && origSuiteNames.has(d.name) && d.call?.arguments?.[0]?.type === 'StringLiteral') {
            // Only rename if this suite contains at least one novel test not in original
            let hasNovelTest = false;
            const checkNovel = (stmts) => {
                for (const s of stmts || []) {
                    const inner = declaration(s);
                    if (inner?.type === 'test' && !origTestSigs.has(`${inner.name}:${signature(inner.callback)}`)) {
                        hasNovelTest = true;
                    } else if (inner?.type === 'suite' && inner.callback?.body?.body) {
                        checkNovel(inner.callback.body.body);
                    }
                }
            };
            checkNovel(d.callback?.body?.body || []);
            if (hasNovelTest) {
                const titleArg = d.call.arguments[0];
                let expandedName = `${d.name} (Expanded Coverage)`;
                while (origSuiteNames.has(expandedName)) expandedName += ' +';
                renameEdits.push({ start: titleArg.start, end: titleArg.end, text: JSON.stringify(expandedName) });
            }
        }
    }
    if (renameEdits.length > 0) {
        for (const edit of renameEdits.sort((a, b) => b.start - a.start)) {
            adjustedProposed = adjustedProposed.slice(0, edit.start) + edit.text + adjustedProposed.slice(edit.end);
        }
    }

    let merged;
    try {
        merged = assembleUnitTestCandidate({ original, proposed: adjustedProposed, testFile }).content;
    } catch {
        return proposed;
    }

    const mergedParsed = parseJavaScriptCode(merged, { filePath: testFile });
    if (!mergedParsed.success) return proposed;

    const remainingOrigSigs = new Map();
    for (const stmt of baseParsed.ast.program.body) {
        const sig = signature(stmt);
        remainingOrigSigs.set(sig, (remainingOrigSigs.get(sig) || 0) + 1);
    }

    const novelMocks = [];
    const novelDynImports = [];
    const novelSuites = [];
    const otherNovelTopStmts = [];
    let hasBeforeAllImport = false;
    let jestGlobalsImportEnd = null;

    for (const stmt of mergedParsed.ast.program.body) {
        if (stmt.type === 'ImportDeclaration') {
            if (stmt.source?.value === '@jest/globals') {
                jestGlobalsImportEnd = jestGlobalsImportEnd ?? stmt.end;
            }
            for (const sp of stmt.specifiers || []) {
                if (sp.local?.name === 'beforeAll') hasBeforeAllImport = true;
            }
            continue;
        }
        const sig = signature(stmt);
        const count = remainingOrigSigs.get(sig) || 0;
        if (count > 0) {
            remainingOrigSigs.set(sig, count - 1);
            continue;
        }
        const decl = declaration(stmt);
        if (decl?.type === 'suite' && origSuiteNames.has(decl.name)) {
            continue;
        }
        const mockInfo = extractTopLevelUnstableMock(stmt, merged, testFile);
        if (mockInfo) {
            novelMocks.push({ stmt, ...mockInfo });
            continue;
        }
        const dynItems = extractTopLevelDynamicImports(stmt, merged);
        if (dynItems.length > 0 && (stmt.declarations || []).every(d => d.init && containsDynamicImportCall(d.init))) {
            novelDynImports.push({ stmt, items: dynItems });
            continue;
        }
        if (decl?.type === 'suite' && decl.callback?.body?.type === 'BlockStatement') {
            const suiteText = merged.slice(stmt.start, stmt.end);
            if (!/\bjest\.resetModules\s*\(/.test(suiteText)) {
                novelSuites.push({ stmt, decl });
            }
            continue;
        }
        if (!decl) {
            otherNovelTopStmts.push(stmt);
        }
    }

    const hasLateOrigMocks = origMocks.some(m => m.start > lastOrigDynImportEnd);
    if ((!novelMocks.length && !hasLateOrigMocks) || !novelSuites.length) return proposed;

    // Deduplicate mocks by normalized module specifier while merging earlier & later mock exports
    // so existing partial mock spies (e.g. mockEventFindFirst) AND newly added mock methods both survive,
    // and any unmocked nested model/method auto-vivifies instead of throwing TypeError on undefined.
    const mocksByNorm = new Map();
    for (const m of [...origMocks, ...novelMocks]) {
        if (!mocksByNorm.has(m.normSpec)) mocksByNorm.set(m.normSpec, []);
        mocksByNorm.get(m.normSpec).push(m);
    }

    const allDynItems = [...origDynImports, ...novelDynImports.flatMap(d => d.items)];
    const uniqueVars = [...new Set(allDynItems.flatMap(item => item.names))];
    if (!uniqueVars.length) return proposed;

    // Deduplicate assignments by target pattern text (later assignment overrides earlier for same bindings)
    const assignByVarsKey = new Map();
    for (const item of allDynItems) {
        assignByVarsKey.set(item.names.join(','), item.assignCode);
    }

    const autoMockHelper = [
        `    const __covaiDefaultFn = (name) => /^(?:findMany|groupBy|\\$queryRaw)/.test(String(name))`,
        `      ? jest.fn().mockResolvedValue([])`,
        `      : /^count/.test(String(name))`,
        `        ? jest.fn().mockResolvedValue(0)`,
        `        : jest.fn().mockResolvedValue(null);`,
        `    const __covaiProxies = new WeakMap();`,
        `    const __covaiAutoObj = (base = {}) => {`,
        `      if (!base || typeof base !== 'object') return base;`,
        `      if (__covaiProxies.has(base)) return __covaiProxies.get(base);`,
        `      const px = new Proxy(base, {`,
        `        get(t, p) {`,
        `          if (p === 'then' || p === 'catch' || p === '__esModule' || typeof p === 'symbol') return t[p];`,
        `          const existingVal = !(p in Object.prototype) ? t[p] : (Object.prototype.hasOwnProperty.call(t, p) ? t[p] : undefined);`,
        `          if (existingVal !== undefined) {`,
        `            return (existingVal && typeof existingVal === 'object' && !Array.isArray(existingVal) && typeof existingVal !== 'function') ? __covaiAutoObj(existingVal) : existingVal;`,
        `          }`,
        `          t[p] = new Proxy(__covaiDefaultFn(p), {`,
        `            get(fnT, subP) {`,
        `              if (subP in fnT || typeof subP === 'symbol' || subP === 'then' || subP === 'catch') return fnT[subP];`,
        `              fnT[subP] = __covaiDefaultFn(subP);`,
        `              return fnT[subP];`,
        `            }`,
        `          });`,
        `          return t[p];`,
        `        }`,
        `      });`,
        `      __covaiProxies.set(base, px);`,
        `      return px;`,
        `    };`,
        `    const __covaiMergeMod = (...mods) => {`,
        `      const merged = {};`,
        `      const defaults = [];`,
        `      for (const mod of mods) {`,
        `        if (!mod || (typeof mod !== 'object' && typeof mod !== 'function')) continue;`,
        `        for (const [k, v] of Object.entries(mod)) {`,
        `          if (k === 'default' && v && typeof v === 'object' && !Array.isArray(v)) {`,
        `            defaults.push(v);`,
        `          } else if (v !== undefined) {`,
        `            merged[k] = v;`,
        `          }`,
        `        }`,
        `      }`,
        `      if (defaults.length > 0) {`,
        `        const latestDefault = defaults[defaults.length - 1];`,
        `        for (let i = 0; i < defaults.length - 1; i++) {`,
        `          for (const [dk, dv] of Object.entries(defaults[i])) {`,
        `            if (dv && typeof dv === 'object' && !Array.isArray(dv) && typeof dv !== 'function') {`,
        `              const targetSub = latestDefault[dk];`,
        `              if (targetSub && typeof targetSub === 'object') {`,
        `                for (const [mk, mv] of Object.entries(dv)) {`,
        `                  if (mv !== undefined) { try { targetSub[mk] = mv; } catch (_) {} }`,
        `                }`,
        `              } else {`,
        `                try { latestDefault[dk] = dv; } catch (_) {}`,
        `              }`,
        `            } else if (dv !== undefined && !(dk in latestDefault)) {`,
        `              try { latestDefault[dk] = dv; } catch (_) {}`,
        `            }`,
        `          }`,
        `        }`,
        `        merged.default = __covaiAutoObj(latestDefault);`,
        `      }`,
        `      return merged;`,
        `    };`,
    ];

    const mockRegistrations = [];
    for (const [, list] of mocksByNorm) {
        if (list.length === 1) {
            const single = list[0];
            // Extract factory argument (2nd arg of unstable_mockModule) if cleanly parseable, else call directly
            const callParsed = parseJavaScriptCode(single.callCode, { filePath: testFile });
            const callExpr = callParsed.success ? callParsed.ast.program.body[0]?.expression : null;
            if (callExpr?.type === 'CallExpression' && callExpr.arguments?.length >= 2) {
                const specText = single.callCode.slice(callExpr.arguments[0].start, callExpr.arguments[0].end);
                const factoryText = single.callCode.slice(callExpr.arguments[1].start, callExpr.arguments[1].end);
                mockRegistrations.push(`    await jest.unstable_mockModule(${specText}, async () => __covaiMergeMod(await (${factoryText})()));`);
            } else {
                mockRegistrations.push(`    await ${single.callCode};`);
            }
        } else {
            const last = list[list.length - 1];
            const factories = [];
            let specText = JSON.stringify(last.spec);
            for (const item of list) {
                const cp = parseJavaScriptCode(item.callCode, { filePath: testFile });
                const ce = cp.success ? cp.ast.program.body[0]?.expression : null;
                if (ce?.type === 'CallExpression' && ce.arguments?.length >= 2) {
                    specText = item.callCode.slice(ce.arguments[0].start, ce.arguments[0].end);
                    factories.push(`await (${item.callCode.slice(ce.arguments[1].start, ce.arguments[1].end)})()`);
                }
            }
            if (factories.length > 0) {
                mockRegistrations.push(`    await jest.unstable_mockModule(${specText}, async () => __covaiMergeMod(${factories.join(', ')}));`);
            } else {
                mockRegistrations.push(`    await ${last.callCode};`);
            }
        }
    }

    const trackedIsolatedVars = new Set(uniqueVars);
    const relocatedTopStmts = [];
    const dependentSetupLines = [];
    for (const stmt of otherNovelTopStmts) {
        if (!nodeReferencesAnyName(stmt, trackedIsolatedVars)) continue;
        if (stmt.type === 'ExpressionStatement') {
            relocatedTopStmts.push(stmt);
            dependentSetupLines.push(`    ${merged.slice(stmt.start, stmt.end).trim()}`);
        } else if (stmt.type === 'VariableDeclaration') {
            const extraAssigns = [];
            let canRelocate = true;
            for (const decl of stmt.declarations || []) {
                const bound = collectBoundPatternNames(decl.id, []);
                if (!bound.length) {
                    canRelocate = false;
                    break;
                }
                for (const name of bound) {
                    if (!trackedIsolatedVars.has(name)) {
                        trackedIsolatedVars.add(name);
                        uniqueVars.push(name);
                    }
                }
                if (decl.init) {
                    const idCode = merged.slice(decl.id.start, decl.id.end);
                    const initCode = merged.slice(decl.init.start, decl.init.end);
                    extraAssigns.push(
                        decl.id.type === 'ObjectPattern'
                            ? `    (${idCode} = ${initCode});`
                            : `    ${idCode} = ${initCode};`,
                    );
                }
            }
            if (canRelocate) {
                relocatedTopStmts.push(stmt);
                dependentSetupLines.push(...extraAssigns);
            }
        }
    }

    const setupBlock = [
        `\n  let ${uniqueVars.join(', ')};`,
        `  beforeAll(async () => {`,
        `    jest.resetModules();`,
        ...autoMockHelper,
        ...mockRegistrations,
        ...[...assignByVarsKey.values()].map(code => `    ${code}`),
        ...dependentSetupLines,
        `  });\n`,
    ].join('\n');

    const edits = [];
    if (jestGlobalsImportEnd !== null && !hasBeforeAllImport) {
        edits.push({ start: jestGlobalsImportEnd, end: jestGlobalsImportEnd, text: `\nimport { beforeAll } from "@jest/globals";` });
    }
    for (const m of novelMocks) {
        edits.push({ start: m.stmt.start, end: m.stmt.end, text: '' });
    }
    for (const d of novelDynImports) {
        edits.push({ start: d.stmt.start, end: d.stmt.end, text: '' });
    }
    for (const r of relocatedTopStmts) {
        edits.push({ start: r.start, end: r.end, text: '' });
    }
    for (const s of novelSuites) {
        const insertPos = s.decl.callback.body.start + 1;
        edits.push({ start: insertPos, end: insertPos, text: setupBlock });
    }

    let transformed = merged;
    for (const edit of edits.sort((a, b) => b.start - a.start)) {
        transformed = transformed.slice(0, edit.start) + edit.text + transformed.slice(edit.end);
    }

    try {
        const verified = assembleUnitTestCandidate({ original, proposed: transformed, testFile });
        return verified.content;
    } catch {
        return proposed;
    }
}

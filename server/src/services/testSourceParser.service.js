import { parse as babelParse } from "@babel/parser";
import * as esprimaModule from "esprima";
const esprima = esprimaModule?.default?.parseScript ? esprimaModule.default : esprimaModule;

/**
 * Extracts Supertest requests from an AI-generated Jest test file content.
 * 
 * @param {string} sourceCode 
 * @param {string} filePath 
 * @returns {Array<{testName: string, suiteName: string, method: string, path: string, testFile: string}>}
 */
export const extractTestRequests = (sourceCode, filePath) => {
    const results = [];
    let ast;
    try {
        const parsed = babelParse(sourceCode, {
            sourceType: "unambiguous",
            ranges: true,
            plugins: [
                "estree",
                "jsx",
                "typescript",
                "decorators-legacy",
                "classProperties",
                "classPrivateProperties",
                "classPrivateMethods",
                "optionalChaining",
                "nullishCoalescingOperator",
                "dynamicImport",
                "objectRestSpread",
                "topLevelAwait",
                "asyncGenerators"
            ],
            errorRecovery: true
        });
        ast = parsed.program || parsed;
    } catch (_) {
        try {
            ast = esprima.parseModule(sourceCode, { jsx: true, tolerant: true, range: true });
        } catch (e) {
            try {
                ast = esprima.parseScript(sourceCode, { tolerant: true, range: true });
            } catch (err) {
                console.error(`[TestSourceParser] Failed to parse AST for ${filePath}`, err.message);
                return results;
            }
        }
    }

    let currentSuite = "";
    let currentTest = "";

    const extractPathFromNode = (node, vars = {}) => {
        if (!node) return null;
        if (node.type === "Literal") {
            return String(node.value);
        }
        if (node.type === "TemplateLiteral") {
            // For template literals like `/api/users/${id}`, resolve expressions using local vars if available
            let extractedPath = "";
            const quasis = node.quasis || [];
            const exprs = node.expressions || [];
            for (let i = 0; i < quasis.length; i++) {
                extractedPath += quasis[i].value.raw;
                if (i < exprs.length) {
                    const expr = exprs[i];
                    if (expr.type === "Literal") {
                        extractedPath += String(expr.value);
                    } else if (expr.type === "Identifier" && vars[expr.name] !== undefined && vars[expr.name] !== null) {
                        extractedPath += String(vars[expr.name]);
                    } else if (expr.type === "Identifier") {
                        extractedPath += expr.name;
                    } else {
                        extractedPath += ":param";
                    }
                }
            }
            return extractedPath;
        }
        if (node.type === "Identifier") {
            if (vars[node.name] !== undefined && vars[node.name] !== null) return String(vars[node.name]);
            return node.name || ":param";
        }
        if (node.type === "BinaryExpression" && node.operator === "+") {
            const left = extractPathFromNode(node.left, vars);
            const right = extractPathFromNode(node.right, vars);
            if (left !== "mappingUnavailable" && right !== "mappingUnavailable") {
                return left + right;
            }
        }
        return "mappingUnavailable";
    };

    const extractLiteralOrObject = (node) => {
        if (!node) return null;
        if (node.type === "Literal") return node.value;
        if (node.type === "ObjectExpression") {
            const obj = {};
            for (const prop of (node.properties || [])) {
                const key = prop.key ? (prop.key.name || prop.key.value) : null;
                if (key) {
                    obj[key] = extractLiteralOrObject(prop.value);
                }
            }
            return obj;
        }
        if (node.type === "ArrayExpression") {
            return (node.elements || []).map(extractLiteralOrObject);
        }
        if (node.type === "Identifier") {
            return `<${node.name}>`;
        }
        return null;
    };

    const isRequestCall = (callee) => {
        // match: request(app).get, (0, _supertest.default)(app).get, or Playwright request.get / apiContext.post / page.request.get
        if (callee.type === "MemberExpression") {
            const obj = callee.object;
            const prop = callee.property;

            if (prop.type === "Identifier") {
                const verb = prop.name.toLowerCase();
                if (obj.type === "CallExpression") {
                    const c = obj.callee;
                    const isDirectRequest = c.name === "request" || c.name === "supertest";
                    const isBabelSupertest = (c.type === "SequenceExpression" && c.expressions?.some(e => (e.property?.name === "default" || e.name?.includes("supertest")))) ||
                                             (c.type === "MemberExpression" && c.property?.name === "default" && c.object?.name?.includes("supertest"));
                    if (isDirectRequest || isBabelSupertest) {
                        return verb;
                    }
                }
                if (obj.type === "Identifier" && ["request", "apicontext", "apirequest", "reqcontext"].includes(obj.name.toLowerCase())) {
                    return verb;
                }
                if (obj.type === "MemberExpression" && obj.property?.name === "request") {
                    return verb;
                }
            }
        }
        return null;
    };

    const walk = (node) => {
        if (!node) return;

        const isDescribe = (callee) => {
            if (!callee) return false;
            if (callee.type === "Identifier" && callee.name === "describe") return true;
            if (callee.type === "MemberExpression") {
                if (callee.object?.name === "describe") return true;
                // Playwright: test.describe(...) or test.describe.serial(...)
                if (callee.object?.name === "test" && callee.property?.name === "describe") return true;
                if (callee.object?.type === "MemberExpression" && callee.object.object?.name === "test" && callee.object.property?.name === "describe") return true;
            }
            return false;
        };

        const isTestOrIt = (callee) => {
            if (!callee) return false;
            if (callee.type === "Identifier" && (callee.name === "it" || callee.name === "test")) return true;
            if (callee.type === "MemberExpression" && (callee.object?.name === "it" || callee.object?.name === "test")) return true;
            return false;
        };

        // Track describe() and it()/test() (including .skip, .only)
        if (node.type === "CallExpression") {
            if (isDescribe(node.callee) && node.arguments.length > 0) {
                const oldSuite = currentSuite;
                currentSuite = extractPathFromNode(node.arguments[0]) || currentSuite;
                
                if (node.arguments[1] && (node.arguments[1].type === "ArrowFunctionExpression" || node.arguments[1].type === "FunctionExpression")) {
                    walk(node.arguments[1].body);
                }
                currentSuite = oldSuite;
                return;
            }

            if (isTestOrIt(node.callee) && node.arguments.length > 0) {
                const oldTest = currentTest;
                currentTest = extractPathFromNode(node.arguments[0]) || currentTest;
                
                const fn = node.arguments[1];
                if (fn && (fn.type === "ArrowFunctionExpression" || fn.type === "FunctionExpression") && fn.body) {
                    // Pre-scan test body for local variables, send payload, and expectedStatus
                    const testVars = {};
                    let testPayload = null;
                    let testQueryParams = null;
                    let testExpectedStatus = null;
                    let testExpectedStatuses = null;

                    const isStatusExpression = (expr) => {
                        if (!expr) return false;
                        const isStatusProp =
                            expr.type === "MemberExpression" &&
                            (expr.property?.name === "status" || expr.property?.name === "statusCode");
                        const isStatusCall =
                            expr.type === "CallExpression" &&
                            expr.callee?.property?.name === "status";
                        return isStatusProp || isStatusCall;
                    };

                    const getStatusObjectName = (expr) => {
                        if (!expr) return "";
                        if (expr.type === "CallExpression") return expr.callee?.object?.name || "";
                        return expr.object?.name || "";
                    };

                    const scanTestBody = (bNode) => {
                        if (!bNode) return;
                        if (bNode.type === "VariableDeclaration") {
                            for (const decl of (bNode.declarations || [])) {
                                if (decl.id?.name && decl.init) {
                                    testVars[decl.id.name] = extractLiteralOrObject(decl.init);
                                }
                            }
                        }
                        if (bNode.type === "CallExpression") {
                            const propName = bNode.callee?.property?.name;
                            if (propName === "send" && bNode.arguments?.[0]) {
                                const arg = bNode.arguments[0];
                                if (arg.type === "Identifier" && testVars[arg.name] !== undefined) {
                                    testPayload = testVars[arg.name];
                                } else {
                                    testPayload = extractLiteralOrObject(arg);
                                }
                            }
                            if (propName === "query" && bNode.arguments?.[0]) {
                                const arg = bNode.arguments[0];
                                if (arg.type === "Identifier" && testVars[arg.name] !== undefined) {
                                    testQueryParams = testVars[arg.name];
                                } else {
                                    testQueryParams = extractLiteralOrObject(arg);
                                }
                            }
                            if ((propName === "toBe" || propName === "toEqual" || propName === "toStrictEqual") && bNode.arguments?.[0]) {
                                const argVal = bNode.arguments[0];
                                const targetObj = bNode.callee?.object;
                                const targetArg = targetObj?.arguments?.[0];
                                if (isStatusExpression(targetArg) && argVal.type === "Literal" && typeof argVal.value === "number") {
                                    const objName = getStatusObjectName(targetArg);
                                    const isSetupOrTeardown = /^(created|create|seed|setup|init|verify|teardown|cleanup|after)/i.test(objName);
                                    if ((!testExpectedStatus && !isSetupOrTeardown) || (!isSetupOrTeardown && (objName === "res" || objName === "response" || /res$/i.test(objName)))) {
                                        testExpectedStatus = argVal.value;
                                    } else if (!testExpectedStatus) {
                                        testExpectedStatus = argVal.value;
                                    }
                                }
                            }
                            // Support expect([404, 400]).toContain(res.status) and expect(res.status).toBeOneOf([404, 400])
                            if (propName === "toContain" && bNode.arguments?.[0]) {
                                const argVal = bNode.arguments[0];
                                const targetObj = bNode.callee?.object;
                                const targetArg = targetObj?.arguments?.[0];
                                if (targetArg?.type === "ArrayExpression" && isStatusExpression(argVal)) {
                                    const nums = (targetArg.elements || [])
                                        .filter((el) => el?.type === "Literal" && typeof el.value === "number")
                                        .map((el) => el.value);
                                    if (nums.length > 0) {
                                        const objName = getStatusObjectName(argVal);
                                        const isSetupOrTeardown = /^(created|create|seed|setup|init|verify|teardown|cleanup|after)/i.test(objName);
                                        if (!isSetupOrTeardown || !testExpectedStatus) {
                                            testExpectedStatuses = nums;
                                            testExpectedStatus = nums[0];
                                        }
                                    }
                                }
                            }
                        }
                        for (const k in bNode) {
                            if (bNode[k] && typeof bNode[k] === "object") {
                                if (Array.isArray(bNode[k])) {
                                    bNode[k].forEach(scanTestBody);
                                } else {
                                    scanTestBody(bNode[k]);
                                }
                            }
                        }
                    };

                    scanTestBody(fn.body);

                    const testRequests = [];
                    // Now scan for request calls inside this test
                    const scanRequests = (rNode) => {
                        if (!rNode) return;
                        if (rNode.type === "CallExpression") {
                            const isFastifyInject =
                                rNode.callee?.type === "MemberExpression" &&
                                rNode.callee.property?.type === "Identifier" &&
                                rNode.callee.property.name === "inject" &&
                                rNode.arguments.length > 0;
                            if (isFastifyInject) {
                                const firstArg = rNode.arguments[0];
                                let injectMethod = "get";
                                let reqPath = "mappingUnavailable";
                                let injectPayload = testPayload;
                                let qParams = testQueryParams;
                                if (firstArg?.type === "ObjectExpression") {
                                    for (const prop of firstArg.properties || []) {
                                        const key = prop.key ? prop.key.name || prop.key.value : null;
                                        if (key === "method") {
                                            const mVal = extractPathFromNode(prop.value, testVars);
                                            if (mVal && mVal !== "mappingUnavailable") {
                                                injectMethod = String(mVal).toLowerCase();
                                            }
                                        } else if (key === "url" || key === "path") {
                                            reqPath = extractPathFromNode(prop.value, testVars) || "mappingUnavailable";
                                        } else if (key === "payload" || key === "body") {
                                            injectPayload = extractLiteralOrObject(prop.value);
                                        } else if (key === "query") {
                                            qParams = extractLiteralOrObject(prop.value);
                                        }
                                    }
                                } else {
                                    reqPath = extractPathFromNode(firstArg, testVars) || "mappingUnavailable";
                                }
                                if (["get", "post", "put", "patch", "delete"].includes(injectMethod)) {
                                    if (!qParams && reqPath.includes("?")) {
                                        try {
                                            const queryStr = reqPath.split("?")[1];
                                            const parsedQ = {};
                                            new URLSearchParams(queryStr).forEach((val, key) => {
                                                parsedQ[key] = val;
                                            });
                                            qParams = parsedQ;
                                        } catch (_) {}
                                    }
                                    const codeRange = Array.isArray(node.range)
                                        ? node.range
                                        : typeof node.start === "number" && typeof node.end === "number"
                                          ? [node.start, node.end]
                                          : null;
                                    testRequests.push({
                                        suiteName: currentSuite,
                                        testName: currentTest,
                                        method: injectMethod.toUpperCase(),
                                        path: reqPath,
                                        testFile: filePath,
                                        payload: injectPayload,
                                        queryParams: qParams,
                                        expectedStatus: testExpectedStatus,
                                        ...(testExpectedStatuses ? { expectedStatuses: testExpectedStatuses } : {}),
                                        code: codeRange ? sourceCode.slice(codeRange[0], codeRange[1]) : undefined,
                                    });
                                }
                            }
                            const method = isRequestCall(rNode.callee);
                            if (method && ['get', 'post', 'put', 'patch', 'delete'].includes(method)) {
                                let reqPath = "mappingUnavailable";
                                if (rNode.arguments.length > 0) {
                                    reqPath = extractPathFromNode(rNode.arguments[0], testVars) || "mappingUnavailable";
                                }

                                // Parse query string from path if present
                                let qParams = testQueryParams;
                                if (!qParams && reqPath.includes("?")) {
                                    try {
                                        const queryStr = reqPath.split("?")[1];
                                        const parsedQ = {};
                                        new URLSearchParams(queryStr).forEach((val, key) => {
                                            parsedQ[key] = val;
                                        });
                                        qParams = parsedQ;
                                    } catch (_) {}
                                }

                                const codeRange = Array.isArray(node.range)
                                    ? node.range
                                    : typeof node.start === "number" && typeof node.end === "number"
                                      ? [node.start, node.end]
                                      : null;
                                testRequests.push({
                                    suiteName: currentSuite,
                                    testName: currentTest,
                                    method: method.toUpperCase(),
                                    path: reqPath,
                                    testFile: filePath,
                                    payload: testPayload,
                                    queryParams: qParams,
                                    expectedStatus: testExpectedStatus,
                                    ...(testExpectedStatuses ? { expectedStatuses: testExpectedStatuses } : {}),
                                    code: codeRange ? sourceCode.slice(codeRange[0], codeRange[1]) : undefined,
                                });
                            }
                        }
                        for (const k in rNode) {
                            if (rNode[k] && typeof rNode[k] === "object") {
                                if (Array.isArray(rNode[k])) {
                                    rNode[k].forEach(scanRequests);
                                } else {
                                    scanRequests(rNode[k]);
                                }
                            }
                        }
                    };

                    scanRequests(fn.body);

                    if (testRequests.length === 1) {
                        results.push(testRequests[0]);
                    } else if (testRequests.length > 1) {
                        // When a test contains multiple requests (e.g. setup POST then target PUT/DELETE),
                        // choose the single primary target request for this test.
                        let targetRequest = null;
                        const suiteUpper = (currentSuite || "").toUpperCase();
                        const testUpper = (currentTest || "").toUpperCase();

                        // 1. Prioritize request whose method AND path match currentSuite
                        for (const req of testRequests) {
                            const methodMatch = suiteUpper.includes(req.method);
                            const cleanReq = (req.path || "").split("?")[0].replace(/\/+$/, "") || "/";
                            const reqBase = cleanReq.includes("/") ? cleanReq.split("/").slice(-1)[0] : cleanReq;
                            const pathMatch = suiteUpper.includes(cleanReq) || (reqBase && suiteUpper.includes(reqBase));
                            if (methodMatch && pathMatch) {
                                targetRequest = req;
                                break;
                            }
                        }

                        // 2. Prioritize request whose method matches currentSuite
                        if (!targetRequest) {
                            for (const req of testRequests) {
                                if (suiteUpper.includes(req.method)) {
                                    targetRequest = req;
                                    break;
                                }
                            }
                        }

                        // 2b. Prioritize request whose method AND path match test name
                        if (!targetRequest) {
                            for (const req of testRequests) {
                                const methodMatch = testUpper.includes(req.method);
                                const cleanReq = (req.path || "").split("?")[0].replace(/\/+$/, "") || "/";
                                const reqBase = cleanReq.includes("/") ? cleanReq.split("/").slice(-1)[0] : cleanReq;
                                const pathMatch = testUpper.includes(cleanReq) || (reqBase && testUpper.includes(reqBase));
                                if (methodMatch && pathMatch) {
                                    targetRequest = req;
                                    break;
                                }
                            }
                        }

                        // 3. Prioritize request whose method matches test name
                        if (!targetRequest) {
                            for (const req of testRequests) {
                                if (testUpper.includes(req.method)) {
                                    targetRequest = req;
                                    break;
                                }
                            }
                        }

                        // 4. Default: Pick the LAST request in the test body (the "Act" call in Arrange-Act-Assert)
                        if (!targetRequest) {
                            targetRequest = testRequests[testRequests.length - 1];
                        }

                        results.push(targetRequest);
                    }
                }
                currentTest = oldTest;
                return;
            }
        }

        // Walk children
        for (const key in node) {
            if (node[key] && typeof node[key] === "object") {
                if (Array.isArray(node[key])) {
                    node[key].forEach(child => walk(child));
                } else {
                    walk(node[key]);
                }
            }
        }
    };

    walk(ast);
    return results;
};

/**
 * Extracts static describe / it / test blocks from a Unit test file (Jest or Vitest)
 * so existing repository test scenarios can be displayed and inspected before running tests.
 *
 * @param {string} sourceCode
 * @param {string} filePath
 * @returns {Array<{title: string, ancestorTitles: string[], suiteName: string, status: string, startLine: number|null, line: number|null, code: string|null}>}
 */
export const extractStaticUnitTestAssertions = (sourceCode = "", filePath = "") => {
    const results = [];
    if (!sourceCode || typeof sourceCode !== "string") return results;

    let ast = null;
    try {
        const parsed = babelParse(sourceCode, {
            sourceType: "unambiguous",
            ranges: true,
            plugins: [
                "estree",
                "jsx",
                "typescript",
                "decorators-legacy",
                "classProperties",
                "classPrivateProperties",
                "classPrivateMethods",
                "optionalChaining",
                "nullishCoalescingOperator",
                "dynamicImport",
                "objectRestSpread",
                "topLevelAwait",
                "asyncGenerators",
            ],
            errorRecovery: true,
        });
        ast = parsed.program || parsed;
    } catch (_) {
        try {
            ast = esprima.parseModule(sourceCode, { jsx: true, tolerant: true, range: true, loc: true });
        } catch {
            try {
                ast = esprima.parseScript(sourceCode, { tolerant: true, range: true, loc: true });
            } catch (err) {
                console.warn(`[TestSourceParser] Static unit AST parse fallback for ${filePath}:`, err.message);
                ast = null;
            }
        }
    }

    const resolveStaticString = (node) => {
        if (!node) return "";
        if (node.type === "Literal" || node.type === "StringLiteral") {
            return String(node.value ?? "");
        }
        if (node.type === "TemplateLiteral") {
            return (node.quasis || []).map((q) => q.value?.raw ?? q.value?.cooked ?? "").join("${...}");
        }
        return "";
    };

    const resolveCalleeChain = (callee) => {
        if (!callee) return { rootName: "", modifiers: [] };
        if (callee.type === "Identifier") {
            return { rootName: callee.name, modifiers: [] };
        }
        if (callee.type === "MemberExpression") {
            const inner = resolveCalleeChain(callee.object);
            const propName = callee.property?.name || callee.property?.value || "";
            return {
                rootName: inner.rootName,
                modifiers: propName ? [...inner.modifiers, propName] : inner.modifiers,
            };
        }
        if (callee.type === "CallExpression") {
            return resolveCalleeChain(callee.callee);
        }
        return { rootName: "", modifiers: [] };
    };

    const suiteStack = [];

    if (ast) {
        const walk = (node) => {
            if (!node || typeof node !== "object") return;

            if (node.type === "CallExpression") {
                const { rootName, modifiers } = resolveCalleeChain(node.callee);
                const isDescribe = ["describe", "context", "suite"].includes(rootName);
                const isTest = ["it", "test"].includes(rootName);

                if (isDescribe && node.arguments?.length >= 2) {
                    const title = resolveStaticString(node.arguments[0]);
                    if (title) suiteStack.push(title);
                    for (let i = 1; i < node.arguments.length; i++) {
                        walk(node.arguments[i]);
                    }
                    if (title) suiteStack.pop();
                    return;
                }

                if (isTest && node.arguments?.length >= 2) {
                    const title = resolveStaticString(node.arguments[0]);
                    if (title) {
                        const isSkipped = modifiers.some((m) => ["skip", "todo", "fixme"].includes(m));
                        const codeRange = Array.isArray(node.range)
                            ? node.range
                            : typeof node.start === "number" && typeof node.end === "number"
                              ? [node.start, node.end]
                              : null;
                        const startLine = node.loc?.start?.line ?? null;
                        const codeSnippet = codeRange ? sourceCode.slice(codeRange[0], codeRange[1]) : null;
                        const leadingChunk =
                            codeRange && codeRange[0] > 0
                                ? sourceCode.slice(Math.max(0, codeRange[0] - 240), codeRange[0])
                                : "";
                        const coversMatches = [
                            ...`${leadingChunk}\n${title}\n${codeSnippet || ""}`.matchAll(
                                /@covers\s*[:\-]?\s*([^\n\r*]+)/gi,
                            ),
                        ];
                        const targetFunctions = [
                            ...new Set(
                                coversMatches
                                    .flatMap((m) => String(m[1] || "").split(/[,+/|&\s]+/))
                                    .map((s) => s.trim().replace(/\(\)$/, ""))
                                    .filter((s) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(s)),
                            ),
                        ];
                        results.push({
                            title,
                            ancestorTitles: [...suiteStack],
                            suiteName: suiteStack.join(" > "),
                            status: isSkipped ? "pending" : "not_run",
                            startLine,
                            line: startLine,
                            code: codeSnippet,
                            ...(targetFunctions.length > 0 ? { targetFunctions } : {}),
                        });
                    }
                    return;
                }
            }

            for (const key in node) {
                if (key === "loc" || key === "range" || key === "tokens" || key === "comments") continue;
                const val = node[key];
                if (!val || typeof val !== "object") continue;
                if (Array.isArray(val)) {
                    for (const child of val) walk(child);
                } else {
                    walk(val);
                }
            }
        };

        walk(ast);
    }

    if (results.length === 0) {
        // Regex fallback for edge files that failed AST parsing
        const testRegex = /(?:^|\n)\s*(?:it|test)(?:\.(?:skip|only|todo))?\s*\(\s*(['"`])((?:\\.|(?!\1).)+)\1/g;
        let match;
        while ((match = testRegex.exec(sourceCode)) !== null) {
            const title = match[2]?.trim();
            if (!title) continue;
            const line = sourceCode.slice(0, match.index).split("\n").length;
            results.push({
                title,
                ancestorTitles: [],
                suiteName: "",
                status: /\.skip|\.todo/.test(match[0]) ? "pending" : "not_run",
                startLine: line,
                line,
                code: null,
            });
        }
    }

    return results;
};

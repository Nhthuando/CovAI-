import fs from "node:fs";
import path from "node:path";
import { parse as babelParse } from "@babel/parser";
import _traverse from "@babel/traverse";
import { computeFourMetricAveragePct } from "../../../shared/coverageAverage.js";

const traverse = _traverse?.default || _traverse;

const AST_CACHE_MAX = 64;
const astSourceCache = new Map();

const BABEL_PLUGINS = [
  "jsx",
  "typescript",
  "decorators-legacy",
  "classProperties",
  "classPrivateProperties",
  "classPrivateMethods",
  "dynamicImport",
  "optionalChaining",
  "nullishCoalescingOperator",
  "objectRestSpread",
  "topLevelAwait",
];

const normalizeSlash = (p) =>
  String(p || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .trim();

const formatLineSpan = (startLine, endLine) => {
  const s = Number(startLine) || 0;
  const e = Number(endLine) || s;
  if (!s) return "Line ?";
  return e > s ? `L${s}–${e}` : `L${s}`;
};

const compactCode = (text, maxLen = 115) => {
  const cleaned = String(text || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
};

/**
 * Resolve a relative or absolute coverage file path against `rootDir` (including common
 * monorepo subpackages such as `client/`, `frontend/`, `server/`, `backend/`).
 */
export const resolveSourceFileOnDisk = (rootDir, filePath) => {
  if (!filePath) return null;
  const raw = String(filePath).trim();
  if (path.isAbsolute(raw) && fs.existsSync(raw)) {
    return raw;
  }
  if (!rootDir) return null;

  const rel = normalizeSlash(raw);
  const candidates = [
    path.resolve(rootDir, rel),
    path.resolve(rootDir, "..", rel),
  ];
  for (const prefix of ["server", "backend", "api", "client", "frontend", "web", "public"]) {
    candidates.push(path.resolve(rootDir, prefix, rel));
    candidates.push(path.resolve(rootDir, "..", prefix, rel));
  }

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch (err) {
      // Ignore inaccessible candidate paths while probing workspace directories
      if (process.env.COVAI_DEBUG_GAPS === "true") {
        console.warn("[CoverageGapExplainer] Candidate stat skipped:", err?.message);
      }
    }
  }
  return null;
};

const loadParsedSource = (absPath) => {
  if (!absPath) return null;
  try {
    const stat = fs.statSync(absPath);
    const cached = astSourceCache.get(absPath);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      return cached;
    }

    const code = fs.readFileSync(absPath, "utf8");
    const lines = code.split(/\r?\n/);
    let ast = null;
    try {
      ast = babelParse(code, {
        sourceType: "unambiguous",
        allowReturnOutsideFunction: true,
        errorRecovery: true,
        plugins: BABEL_PLUGINS,
      });
    } catch (parseErr) {
      if (process.env.COVAI_DEBUG_GAPS === "true") {
        console.warn(
          `[CoverageGapExplainer] AST parse fallback to line heuristics for ${absPath}:`,
          parseErr?.message,
        );
      }
    }

    const indexed = indexAstConstructs(ast, code, lines);
    const record = { mtimeMs: stat.mtimeMs, code, lines, ast, indexed };
    if (astSourceCache.size >= AST_CACHE_MAX) {
      const oldestKey = astSourceCache.keys().next().value;
      if (oldestKey) astSourceCache.delete(oldestKey);
    }
    astSourceCache.set(absPath, record);
    return record;
  } catch (err) {
    console.warn(`[CoverageGapExplainer] Failed to read source ${absPath}:`, err?.message);
    return null;
  }
};

const sliceNodeText = (code, node, maxLen = 90) => {
  if (!code || !node || typeof node.start !== "number" || typeof node.end !== "number") {
    return "";
  }
  return compactCode(code.slice(node.start, node.end), maxLen);
};

const inferFunctionName = (nodePath) => {
  const node = nodePath.node;
  if (node.id?.name) return node.id.name;
  if (node.key?.name) return node.key.name;
  if (node.key?.value) return String(node.key.value);
  const parent = nodePath.parent;
  if (parent?.type === "VariableDeclarator" && parent.id?.name) {
    return parent.id.name;
  }
  if (parent?.type === "AssignmentExpression" && parent.left) {
    if (parent.left.name) return parent.left.name;
    if (parent.left.property?.name) return parent.left.property.name;
  }
  if (parent?.type === "ObjectProperty" && (parent.key?.name || parent.key?.value)) {
    return parent.key.name || String(parent.key.value);
  }
  if (parent?.type === "CallExpression" && parent.callee) {
    const calleeName =
      parent.callee.property?.name || parent.callee.name || "";
    const firstArg = parent.arguments?.[0];
    if (
      calleeName &&
      firstArg &&
      (firstArg.type === "StringLiteral" || typeof firstArg.value === "string")
    ) {
      return `${calleeName}('${firstArg.value}') callback`;
    }
    if (calleeName) return `${calleeName}() callback`;
  }
  return "anonymous function";
};

const indexAstConstructs = (ast, code) => {
  const constructs = {
    functions: [],
    catches: [],
    ifs: [],
    ternaries: [],
    logicals: [],
    switches: [],
  };
  if (!ast || typeof traverse !== "function") return constructs;

  try {
    traverse(ast, {
      Function(nodePath) {
        const loc = nodePath.node.loc;
        if (!loc) return;
        constructs.functions.push({
          name: inferFunctionName(nodePath),
          paramsCount: Array.isArray(nodePath.node.params)
            ? nodePath.node.params.length
            : 0,
          paramNames: (nodePath.node.params || []).map(
            (p) => p?.name || p?.left?.name || "",
          ),
          startLine: loc.start.line,
          endLine: loc.end.line,
          snippet: sliceNodeText(code, nodePath.node, 110),
        });
      },
      CatchClause(nodePath) {
        const loc = nodePath.node.loc;
        if (!loc) return;
        constructs.catches.push({
          startLine: loc.start.line,
          endLine: loc.end.line,
          bodyText: sliceNodeText(code, nodePath.node.body, 180),
        });
      },
      IfStatement(nodePath) {
        const loc = nodePath.node.loc;
        if (!loc) return;
        constructs.ifs.push({
          startLine: loc.start.line,
          endLine: loc.end.line,
          testLine: nodePath.node.test?.loc?.start?.line || loc.start.line,
          testText: sliceNodeText(code, nodePath.node.test, 80),
          consequentStart:
            nodePath.node.consequent?.loc?.start?.line || loc.start.line,
          consequentEnd:
            nodePath.node.consequent?.loc?.end?.line || loc.end.line,
          consequentText: sliceNodeText(code, nodePath.node.consequent, 180),
          hasAlternate: Boolean(nodePath.node.alternate),
          alternateStart: nodePath.node.alternate?.loc?.start?.line || null,
          alternateEnd: nodePath.node.alternate?.loc?.end?.line || null,
          alternateText: nodePath.node.alternate
            ? sliceNodeText(code, nodePath.node.alternate, 180)
            : "",
        });
      },
      ConditionalExpression(nodePath) {
        const loc = nodePath.node.loc;
        if (!loc) return;
        constructs.ternaries.push({
          startLine: loc.start.line,
          endLine: loc.end.line,
          testText: sliceNodeText(code, nodePath.node.test, 65),
          consequentText: sliceNodeText(code, nodePath.node.consequent, 55),
          alternateText: sliceNodeText(code, nodePath.node.alternate, 55),
        });
      },
      LogicalExpression(nodePath) {
        const loc = nodePath.node.loc;
        if (!loc) return;
        constructs.logicals.push({
          startLine: loc.start.line,
          endLine: loc.end.line,
          operator: nodePath.node.operator || "||",
          leftText: sliceNodeText(code, nodePath.node.left, 55),
          rightText: sliceNodeText(code, nodePath.node.right, 55),
        });
      },
      SwitchCase(nodePath) {
        const loc = nodePath.node.loc;
        if (!loc) return;
        constructs.switches.push({
          startLine: loc.start.line,
          endLine: loc.end.line,
          caseLabel: nodePath.node.test
            ? `case ${sliceNodeText(code, nodePath.node.test, 45)}`
            : "default",
          bodyText: sliceNodeText(code, nodePath.node, 140),
        });
      },
    });
  } catch (err) {
    if (process.env.COVAI_DEBUG_GAPS === "true") {
      console.warn("[CoverageGapExplainer] AST traversal warning:", err?.message);
    }
  }

  return constructs;
};

const getCodePreview = (parsedSource, startLine, endLine) => {
  if (!parsedSource?.lines?.length || !startLine) return "";
  const sIdx = Math.max(0, Number(startLine) - 1);
  const eIdx = Math.min(
    parsedSource.lines.length - 1,
    Math.max(sIdx, Number(endLine || startLine) - 1),
  );
  const picked = [];
  for (let i = sIdx; i <= eIdx && picked.length < 3; i++) {
    const trimmed = parsedSource.lines[i].trim();
    if (trimmed && trimmed !== "{" && trimmed !== "}") {
      picked.push(trimmed);
    }
  }
  if (picked.length === 0 && parsedSource.lines[sIdx]) {
    picked.push(parsedSource.lines[sIdx].trim());
  }
  return compactCode(picked.join(" "), 115);
};

const pillarLabel = (pillar) => {
  const norm = String(pillar || "").toLowerCase();
  if (norm === "system") return "System E2E";
  if (norm === "integration") return "Integration";
  return "Unit";
};

/**
 * Semantic classification of an uncovered code block / condition into plain English.
 */
const classifyCodeConstructReason = ({
  testText = "",
  bodyText = "",
  isCatch = false,
  pillar = "unit",
}) => {
  const combined = `${testText} ${bodyText}`;
  const lower = combined.toLowerCase();
  const pLabel = pillarLabel(pillar);

  if (isCatch) {
    if (/\b404\b|not\s*found|không tìm thấy|enoent/i.test(combined)) {
      return {
        category: "ERROR_FALLBACK",
        reason:
          "Error catch block returning HTTP 404: only runs when looking up or reading a requested file/resource fails; executed scenarios accessed valid resources.",
      };
    }
    if (/\b(401|403)\b|unauthorized|forbidden|jwt|token/i.test(combined)) {
      return {
        category: "AUTH_GUARD",
        reason:
          "Authentication/authorization catch handler: only runs when token verification or permission checks throw an error.",
      };
    }
    if (/errorstate|textcontent|seterror|toast|alert|console\.error/i.test(combined)) {
      return {
        category: "ERROR_FALLBACK",
        reason: `UI error-state catch block: only executes when the upstream API/async operation fails or rejects; live ${pLabel} requests succeeded.`,
      };
    }
    return {
      category: "ERROR_FALLBACK",
      reason:
        "Exception catch block: only executes when the preceding try block throws or rejects; all executed test calls completed without throwing.",
    };
  }

  // 1. Upstream fetch / HTTP response non-OK guard (`!response.ok`, `status >= 400`)
  if (
    /!\s*(?:response|res|resp)\.ok\b|(?:response|res|resp)\.status\s*[>!]=?\s*[345]\d\d/i.test(
      testText,
    ) ||
    (/!\s*(?:response|res|resp)\.ok\b/i.test(combined) && /throw\s+new\s+Error/i.test(combined))
  ) {
    return {
      category: "UPSTREAM_ERROR_GUARD",
      reason: `Upstream HTTP failure guard (\`${compactCode(testText || "!response.ok", 45)}\`): the server returned HTTP 2xx during ${pLabel} execution, so the error branch did not fire.`,
    };
  }

  // 2. Directory boundary / path traversal / 403 security guard
  if (
    (/startswith\s*\(/i.test(combined) && /\b(resolve|join|public|root|dir)\b/i.test(combined)) ||
    (/\b403\b/.test(combined) && /access\s*denied|forbidden|traversal|origin|csrf|cors/i.test(lower))
  ) {
    return {
      category: "SECURITY_GUARD",
      reason:
        "Security / directory-boundary guard (HTTP 403): rejects paths escaping the allowed root directory (standard URL normalization keeps HTTP requests inside the root).",
    };
  }

  // 3. Unsupported HTTP method (405)
  if (/\b405\b|method\s+not\s+allowed/i.test(combined)) {
    return {
      category: "METHOD_GUARD",
      reason:
        pillar === "system"
          ? "Unsupported HTTP method handler (HTTP 405): browser navigation and UI requests only issued allowed HTTP methods (e.g., GET)."
          : "Unsupported HTTP method fallback (HTTP 405): no executed test sent a disallowed HTTP verb to this handler.",
    };
  }

  // 4. Authentication / role guard (401 / 403)
  if (
    /\b(401|403)\b/.test(combined) ||
    /!\s*req\.(?:user|auth|session)|unauthorized|forbidden|invalid\s+token/i.test(lower)
  ) {
    return {
      category: "AUTH_GUARD",
      reason:
        "Authentication / authorization guard (HTTP 401/403): rejects unauthenticated or insufficient-permission requests not triggered by current scenarios.",
    };
  }

  // 5. Resource Not Found guard (404)
  if (/\b404\b|not\s+found|không tìm thấy/i.test(combined)) {
    return {
      category: "NOT_FOUND_GUARD",
      reason:
        "Missing-resource guard (HTTP 404): only reached when the requested record, file, or route does not exist.",
    };
  }

  // 6. Input validation / 400 / 422 guard
  if (
    /\b(400|422)\b/.test(combined) ||
    /validation|invalid|malformed|is\s+required|missing\s+required/i.test(lower)
  ) {
    return {
      category: "VALIDATION_GUARD",
      reason:
        "Input validation guard (HTTP 400/422): rejects missing or invalid input payloads that were not sent in executed scenarios.",
    };
  }

  // 7. Server startup / environment / process lifecycle guard
  if (
    /process\.env|jest_worker_id|node_env|\.listen\s*\(|sigint|sigterm/i.test(combined)
  ) {
    return {
      category: "RUNTIME_ENV_GUARD",
      reason:
        "Environment or server-startup guard: inactive under the isolated test runtime configuration.",
    };
  }

  // 8. Generic conditional branch with condition expression
  if (testText) {
    return {
      category: "CONDITIONAL_BRANCH",
      reason: `Conditional branch (${compactCode(testText, 65)}) was never satisfied by the inputs in executed ${pLabel} tests.`,
    };
  }

  return {
    category: "UNEXECUTED_PATH",
    reason: `Code path was not reached by any executed ${pLabel} test scenario.`,
  };
};

const explainUncoveredFunction = (fnInfo, astFn, pillar) => {
  const name = fnInfo.name && fnInfo.name !== "(anonymous)"
    ? fnInfo.name
    : astFn?.name || "anonymous callback";
  const paramsCount = astFn?.paramsCount ?? 0;
  const paramNames = (astFn?.paramNames || []).map((n) => n.toLowerCase());
  const snippet = astFn?.snippet || "";
  const pLabel = pillarLabel(pillar);

  if (
    paramsCount === 4 &&
    (paramNames[0]?.includes("err") || /^err/i.test(paramNames[0] || ""))
  ) {
    return {
      category: "ERROR_FALLBACK",
      reason: `Express error middleware \`${name}\` only runs when a route throws or passes an error to \`next(err)\`.`,
    };
  }
  if (/\.listen\b|sigint|sigterm|graceful|shutdown/i.test(`${name} ${snippet}`)) {
    return {
      category: "RUNTIME_ENV_GUARD",
      reason: `Server lifecycle callback \`${name}\` does not execute during isolated test runs.`,
    };
  }
  if (/addeventlistener|^on[A-Z]|^handle[A-Z]|click|submit|input|keydown/i.test(`${name} ${snippet}`)) {
    return {
      category: "UI_INTERACTION",
      reason: `UI event callback \`${name}\` was not triggered during executed ${pLabel} interactions.`,
    };
  }
  return {
    category: "UNINVOKED_FUNCTION",
    reason: `Function \`${name}\` was never invoked by any executed ${pLabel} scenario (not called or mounted on any tested execution path).`,
  };
};

const explainStandaloneBranch = ({
  branch,
  parsedSource,
  pillar,
}) => {
  const line = Number(branch.line) || 0;
  const idx = Number(branch.index ?? branch.idx ?? 0);
  const indexed = parsedSource?.indexed;
  const pLabel = pillarLabel(pillar);

  // 1. Check LogicalExpression (`||`, `??`, `&&`) on this line
  const logical = indexed?.logicals?.find(
    (l) => line >= l.startLine && line <= l.endLine,
  );
  if (logical && (branch.type === "binary-expr" || !branch.type)) {
    if ((logical.operator === "||" || logical.operator === "??") && idx >= 1) {
      return {
        category: "FALLBACK_DEFAULT",
        reason: `Fallback default branch (\`${logical.operator} ${logical.rightText}\`): \`${logical.leftText}\` always resolved to a defined/truthy value for tested inputs, so the fallback was not needed.`,
      };
    }
    if (logical.operator === "&&" && idx >= 1) {
      return {
        category: "CONDITIONAL_BRANCH",
        reason: `Short-circuit \`&&\` branch (\`${logical.rightText}\`): \`${logical.leftText}\` evaluated to falsy in executed tests.`,
      };
    }
  }

  // 2. Check Ternary (`cond ? a : b`) on this line
  const ternary = indexed?.ternaries?.find(
    (t) => line >= t.startLine && line <= t.endLine,
  );
  if (ternary && (branch.type === "cond-expr" || !branch.type)) {
    if (idx === 0) {
      return {
        category: "CONDITIONAL_BRANCH",
        reason: `True branch of ternary (\`${ternary.testText} ? ${ternary.consequentText} : …\`): condition \`${ternary.testText}\` evaluated to false across executed tests.`,
      };
    }
    return {
      category: "CONDITIONAL_BRANCH",
      reason: `False branch of ternary (\`${ternary.testText} ? … : ${ternary.alternateText}\`): condition \`${ternary.testText}\` evaluated to true across executed tests.`,
    };
  }

  // 3. Check IfStatement on this line
  const ifNode = indexed?.ifs?.find(
    (n) => n.testLine === line || n.startLine === line,
  );
  if (ifNode) {
    if (idx === 0) {
      return classifyCodeConstructReason({
        testText: ifNode.testText,
        bodyText: ifNode.consequentText,
        isCatch: false,
        pillar,
      });
    }
    if (ifNode.hasAlternate && ifNode.alternateText) {
      return classifyCodeConstructReason({
        testText: `!(${ifNode.testText})`,
        bodyText: ifNode.alternateText,
        isCatch: false,
        pillar,
      });
    }
    return {
      category: "CONDITIONAL_BRANCH",
      reason: `Bypass/false branch of \`if (${ifNode.testText})\`: condition always evaluated to true during ${pLabel} execution.`,
    };
  }

  // 4. Check SwitchCase
  const sw = indexed?.switches?.find(
    (s) => line >= s.startLine && line <= s.endLine,
  );
  if (sw) {
    return {
      category: "CONDITIONAL_BRANCH",
      reason: `Switch \`${sw.caseLabel}\` branch was not matched by any executed ${pLabel} input.`,
    };
  }

  // 5. Default argument
  if (branch.type === "default-arg") {
    return {
      category: "FALLBACK_DEFAULT",
      reason: "Default parameter value was never used because callers always supplied an explicit argument.",
    };
  }

  const linePreview = getCodePreview(parsedSource, line, line);
  if (linePreview) {
    const classified = classifyCodeConstructReason({
      testText: "",
      bodyText: linePreview,
      isCatch: /\bcatch\b/.test(linePreview),
      pillar,
    });
    if (classified.category !== "UNEXECUTED_PATH") {
      return classified;
    }
  }

  return {
    category: "CONDITIONAL_BRANCH",
    reason: `${idx === 0 ? "Primary" : "Alternate"} decision branch at L${line} was not taken during ${pLabel} test execution.`,
  };
};

/**
 * Core per-file gap analyzer that accepts normalized uncovered lines, branches, statements, and functions.
 */
export const analyzeSingleFileGaps = ({
  filePath,
  absPath = null,
  counters = null,
  uncoveredLines = [],
  uncoveredBranches = [],
  uncoveredFunctions = [],
  uncoveredStatements = [],
  pillar = "unit",
  tier = null,
  maxItems = 6,
}) => {
  const parsedSource = absPath ? loadParsedSource(absPath) : null;
  const indexed = parsedSource?.indexed || null;

  const lineSet = new Set();
  for (const l of uncoveredLines || []) {
    const num = Number(l);
    if (Number.isFinite(num) && num > 0) lineSet.add(num);
  }
  for (const st of uncoveredStatements || []) {
    const sNum = Number(st?.line ?? st?.startLine ?? st);
    const eNum = Number(st?.endLine ?? sNum);
    if (Number.isFinite(sNum) && sNum > 0) {
      const capEnd = Number.isFinite(eNum) && eNum >= sNum ? Math.min(eNum, sNum + 25) : sNum;
      for (let ln = sNum; ln <= capEnd; ln++) {
        lineSet.add(ln);
      }
    }
  }

  const items = [];
  const coveredFnRanges = [];

  // 1. Uncovered Functions (absorb lines/branches inside completely uninvoked functions)
  for (const fn of uncoveredFunctions || []) {
    const startLine = Number(fn?.line ?? fn?.startLine ?? fn?.loc?.start?.line ?? 0);
    const astFn = indexed?.functions?.find(
      (f) =>
        f.startLine === startLine ||
        (startLine > 0 && Math.abs(f.startLine - startLine) <= 1) ||
        (fn?.name && fn.name !== "(anonymous)" && f.name === fn.name),
    );
    const effStart = astFn?.startLine || startLine || 0;
    const effEnd = astFn?.endLine || Number(fn?.endLine ?? fn?.loc?.end?.line ?? effStart);
    if (effStart > 0) {
      coveredFnRanges.push([effStart, Math.max(effStart, effEnd)]);
      for (let ln = effStart; ln <= effEnd; ln++) {
        lineSet.delete(ln);
      }
    }
    const { category, reason } = explainUncoveredFunction(fn, astFn, pillar);
    items.push({
      kind: "function",
      category,
      location: formatLineSpan(effStart, effEnd),
      startLine: effStart || 999999,
      endLine: effEnd || effStart,
      reason,
      codePreview: getCodePreview(parsedSource, effStart, Math.min(effEnd, effStart + 1)),
    });
  }

  const isInsideUncoveredFn = (line) =>
    coveredFnRanges.some(([s, e]) => line >= s && line <= e);

  // 2. Group contiguous uncovered lines (bridging blank/comment/brace-only lines)
  const sortedLines = Array.from(lineSet)
    .filter((ln) => !isInsideUncoveredFn(ln))
    .sort((a, b) => a - b);

  const lineBlocks = [];
  for (const ln of sortedLines) {
    const prev = lineBlocks[lineBlocks.length - 1];
    if (!prev) {
      lineBlocks.push({ startLine: ln, endLine: ln });
      continue;
    }
    let canMerge = ln <= prev.endLine + 1;
    if (!canMerge && parsedSource?.lines && ln <= prev.endLine + 3) {
      let onlyTrivia = true;
      for (let mid = prev.endLine + 1; mid < ln; mid++) {
        const txt = (parsedSource.lines[mid - 1] || "").trim();
        if (txt && !/^(\/\/|\/\*|\*|[{}()[\];]+$)/.test(txt)) {
          onlyTrivia = false;
          break;
        }
      }
      canMerge = onlyTrivia;
    }
    if (canMerge) {
      prev.endLine = ln;
    } else {
      lineBlocks.push({ startLine: ln, endLine: ln });
    }
  }

  const absorbedBranchKeys = new Set();

  for (const block of lineBlocks) {
    let effStart = block.startLine;
    const effEnd = block.endLine;

    // Check if this block is inside a CatchClause or an IfStatement consequent/alternate
    const catchNode = indexed?.catches?.find(
      (c) => effStart >= c.startLine && effEnd <= c.endLine + 1,
    );
    const ifNode = !catchNode
      ? indexed?.ifs?.find(
          (n) =>
            (effStart >= n.consequentStart && effEnd <= n.consequentEnd) ||
            (n.hasAlternate &&
              effStart >= n.alternateStart &&
              effEnd <= n.alternateEnd),
        )
      : null;

    if (catchNode && catchNode.startLine === effStart - 1) {
      effStart = catchNode.startLine;
    } else if (ifNode && ifNode.testLine === effStart - 1 && effStart === ifNode.consequentStart + 1) {
      effStart = ifNode.testLine;
    }

    // Absorb any branch markers tied to this block or its immediate header condition
    for (const br of uncoveredBranches || []) {
      const bLine = Number(br?.line ?? 0);
      if (bLine >= effStart - 1 && bLine <= effEnd) {
        absorbedBranchKeys.add(`${br.id ?? ""}:${br.index ?? br.idx ?? 0}:${bLine}`);
      }
    }

    let classification;
    if (catchNode) {
      classification = classifyCodeConstructReason({
        testText: "",
        bodyText: catchNode.bodyText || getCodePreview(parsedSource, effStart, effEnd),
        isCatch: true,
        pillar,
      });
    } else if (ifNode) {
      const inAlternate =
        ifNode.hasAlternate &&
        block.startLine >= ifNode.alternateStart &&
        block.endLine <= ifNode.alternateEnd;
      classification = classifyCodeConstructReason({
        testText: inAlternate ? `!(${ifNode.testText})` : ifNode.testText,
        bodyText: inAlternate ? ifNode.alternateText : ifNode.consequentText,
        isCatch: false,
        pillar,
      });
    } else {
      const sw = indexed?.switches?.find(
        (s) => block.startLine >= s.startLine && block.endLine <= s.endLine,
      );
      if (sw) {
        classification = {
          category: "CONDITIONAL_BRANCH",
          reason: `Switch \`${sw.caseLabel}\` block was never entered during ${pillarLabel(pillar)} execution.`,
        };
      } else {
        const headerPreview =
          block.startLine > 1
            ? getCodePreview(parsedSource, block.startLine - 1, block.startLine - 1)
            : "";
        const bodyPreview = getCodePreview(parsedSource, effStart, effEnd);
        classification = classifyCodeConstructReason({
          testText: /^if\s*\(/.test(headerPreview) ? headerPreview : "",
          bodyText: bodyPreview,
          isCatch: /\bcatch\b/.test(headerPreview) || /\bcatch\b/.test(bodyPreview),
          pillar,
        });
      }
    }

    items.push({
      kind: "lines",
      category: classification.category,
      location: formatLineSpan(effStart, effEnd),
      startLine: effStart,
      endLine: effEnd,
      reason: classification.reason,
      codePreview: getCodePreview(parsedSource, effStart, effEnd),
    });
  }

  // 3. Remaining standalone uncovered branches (e.g., single-line `if (!res.ok) throw`, `a || b`, `c ? x : y`)
  for (const br of uncoveredBranches || []) {
    const bLine = Number(br?.line ?? 0);
    if (!bLine || isInsideUncoveredFn(bLine)) continue;
    const bKey = `${br.id ?? ""}:${br.index ?? br.idx ?? 0}:${bLine}`;
    if (absorbedBranchKeys.has(bKey)) continue;
    absorbedBranchKeys.add(bKey);

    // If this is the false/fallthrough branch of `if (request.method === 'GET') { ... return; }`
    // and the subsequent fallback line (e.g. 405) is already explained below it, skip duplicate noise
    const ifNode = indexed?.ifs?.find(
      (n) => n.testLine === bLine || n.startLine === bLine,
    );
    const idx = Number(br.index ?? br.idx ?? 0);
    if (
      ifNode &&
      idx === 1 &&
      !ifNode.hasAlternate &&
      /return\b/.test(ifNode.consequentText) &&
      items.some(
        (it) =>
          it.startLine > ifNode.consequentEnd &&
          it.startLine <= ifNode.consequentEnd + 3,
      )
    ) {
      continue;
    }

    const { category, reason } = explainStandaloneBranch({
      branch: br,
      parsedSource,
      pillar,
    });
    items.push({
      kind: "branch",
      category,
      location: `Branch L${bLine}`,
      startLine: bLine,
      endLine: bLine,
      reason,
      codePreview: getCodePreview(parsedSource, bLine, bLine),
    });
  }

  items.sort((a, b) => a.startLine - b.startLine);

  const linesPct = Number(counters?.lines?.pct ?? counters?.linesPct ?? 100);
  const branchesPct = Number(counters?.branches?.pct ?? counters?.branchesPct ?? 100);
  const funcsPct = Number(counters?.functions?.pct ?? counters?.funcsPct ?? 100);
  const stmtsPct = Number(counters?.statements?.pct ?? counters?.stmtsPct ?? linesPct);
  const avgPct = computeFourMetricAveragePct({
    lines: linesPct,
    branches: branchesPct,
    functions: funcsPct,
    statements: stmtsPct,
  });

  if (items.length === 0 && avgPct >= 99.95) {
    return null;
  }

  const totalItems = items.length;
  const visibleItems = items.slice(0, maxItems);

  return {
    filePath: normalizeSlash(filePath),
    ...(tier ? { tier } : {}),
    avgPct,
    linesPct: Number(linesPct.toFixed(1)),
    branchesPct: Number(branchesPct.toFixed(1)),
    funcsPct: Number(funcsPct.toFixed(1)),
    stmtsPct: Number(stmtsPct.toFixed(1)),
    uncoveredLineCount: sortedLines.length,
    uncoveredBranchCount: (uncoveredBranches || []).length,
    uncoveredFunctionCount: (uncoveredFunctions || []).length,
    totalGapItems: totalItems,
    hiddenGapItems: Math.max(0, totalItems - visibleItems.length),
    items: visibleItems,
  };
};

const buildExecutiveGapSummaryText = (files, pillar) => {
  if (!Array.isArray(files) || files.length === 0) {
    return "All measured lines, branches, functions, and statements were executed (100% coverage).";
  }

  const allItems = files.flatMap((f) => f.items || []);
  const defensiveCategories = new Set([
    "ERROR_FALLBACK",
    "UPSTREAM_ERROR_GUARD",
    "SECURITY_GUARD",
    "METHOD_GUARD",
    "FALLBACK_DEFAULT",
    "RUNTIME_ENV_GUARD",
  ]);
  const uninvokedFnCount = files.reduce(
    (sum, f) => sum + Number(f.uncoveredFunctionCount || 0),
    0,
  );
  const allDefensive =
    allItems.length > 0 &&
    uninvokedFnCount === 0 &&
    allItems.every((item) => defensiveCategories.has(item.category));

  if (allDefensive) {
    if (String(pillar).toLowerCase() === "system") {
      return `System E2E exercises real browser user flows against the live application; the remaining uncovered paths across ${files.length} file${files.length > 1 ? "s" : ""} are defensive error handlers, security/method rejection guards, or fallback defaults that healthy UI sessions do not trigger.`;
    }
    return `All primary functional flows were executed; the remaining uncovered paths across ${files.length} file${files.length > 1 ? "s" : ""} are defensive error handlers, security/boundary guards, or fallback defaults explained below.`;
  }

  const totalGaps = files.reduce((sum, f) => sum + Number(f.totalGapItems || 0), 0);
  return `${files.length} measured file${files.length > 1 ? "s have" : " has"} ${totalGaps} uncovered code path${totalGaps === 1 ? "" : "s"}${uninvokedFnCount > 0 ? ` (including ${uninvokedFnCount} uninvoked function${uninvokedFnCount === 1 ? "" : "s"})` : ""}. Review the file breakdown below to see exact lines and why each path was not reached.`;
};

const computeIstanbulEntryCounters = (entry) => {
  const sVals = Object.values(entry?.s || {});
  const fVals = Object.values(entry?.f || {});
  const bVals = Object.values(entry?.b || {}).flatMap((arr) =>
    Array.isArray(arr) ? arr : [],
  );

  const lineHitMap = new Map();
  for (const [id, loc] of Object.entries(entry?.statementMap || {})) {
    const line = loc?.start?.line;
    if (!line) continue;
    const count = Number(entry?.s?.[id] || 0);
    lineHitMap.set(line, Math.max(lineHitMap.get(line) || 0, count));
  }
  const lVals = Array.from(lineHitMap.values());

  const pct = (covered, total) =>
    total > 0 ? Number(((covered * 100) / total).toFixed(2)) : 100;

  const sCov = sVals.filter((v) => Number(v) > 0).length;
  const fCov = fVals.filter((v) => Number(v) > 0).length;
  const bCov = bVals.filter((v) => Number(v) > 0).length;
  const lCov = lVals.filter((v) => Number(v) > 0).length;

  return {
    lines: { covered: lCov, total: lVals.length, pct: pct(lCov, lVals.length) },
    branches: { covered: bCov, total: bVals.length, pct: pct(bCov, bVals.length) },
    functions: { covered: fCov, total: fVals.length, pct: pct(fCov, fVals.length) },
    statements: { covered: sCov, total: sVals.length, pct: pct(sCov, sVals.length) },
  };
};

/**
 * Explain uncovered code gaps from an Istanbul `coverage-final.json` object
 * (used for both Unit Test and Integration Test Executive Reports).
 */
export const explainIstanbulCoverageGaps = ({
  coverageFinal,
  rootDir = null,
  pillar = "unit",
  allowedFiles = null,
  maxItemsPerFile = 6,
} = {}) => {
  if (!coverageFinal || typeof coverageFinal !== "object") {
    return null;
  }

  let allowedNormalized = null;
  if (Array.isArray(allowedFiles) && allowedFiles.length > 0) {
    allowedNormalized = new Map();
    for (const item of allowedFiles) {
      const fp = normalizeSlash(typeof item === "string" ? item : item?.filePath);
      if (fp) {
        allowedNormalized.set(fp.toLowerCase(), {
          displayPath: fp,
          meta: typeof item === "object" ? item : null,
        });
      }
    }
  }

  const fileGaps = [];
  const seenPaths = new Set();

  for (const [rawKey, entry] of Object.entries(coverageFinal)) {
    if (!entry || typeof entry !== "object" || (!entry.s && !entry.statementMap)) {
      continue;
    }

    const rawPath = entry.path || rawKey;
    let relPath = normalizeSlash(rawPath);
    if (rootDir && path.isAbsolute(rawPath)) {
      const relFromRoot = normalizeSlash(path.relative(rootDir, rawPath));
      if (!relFromRoot.startsWith("..")) {
        relPath = relFromRoot;
      }
    }

    let matchedAllowed = null;
    if (allowedNormalized) {
      const lowerRel = relPath.toLowerCase();
      matchedAllowed = allowedNormalized.get(lowerRel) || null;
      if (!matchedAllowed) {
        for (const [allowedKey, val] of allowedNormalized.entries()) {
          if (
            lowerRel.endsWith(`/${allowedKey}`) ||
            allowedKey.endsWith(`/${lowerRel}`)
          ) {
            matchedAllowed = val;
            break;
          }
        }
      }
      if (!matchedAllowed) continue;
      relPath = matchedAllowed.displayPath;
    }

    const dedupKey = relPath.toLowerCase();
    if (seenPaths.has(dedupKey)) continue;
    seenPaths.add(dedupKey);

    const counters = computeIstanbulEntryCounters(entry);
    if (matchedAllowed?.meta) {
      const m = matchedAllowed.meta;
      if (Number.isFinite(Number(m.linesPct ?? m.line))) {
        counters.lines.pct = Number(m.linesPct ?? m.line);
      }
      if (Number.isFinite(Number(m.branchesPct ?? m.branch))) {
        counters.branches.pct = Number(m.branchesPct ?? m.branch);
      }
      if (Number.isFinite(Number(m.funcsPct ?? m.function))) {
        counters.functions.pct = Number(m.funcsPct ?? m.function);
      }
      if (Number.isFinite(Number(m.stmtsPct ?? m.statement))) {
        counters.statements.pct = Number(m.stmtsPct ?? m.statement);
      }
    }

    const lineHits = new Map();
    const uncoveredStatements = [];
    for (const [id, count] of Object.entries(entry.s || {})) {
      const loc = entry.statementMap?.[id];
      const startLine = loc?.start?.line;
      if (!startLine) continue;
      lineHits.set(startLine, Math.max(lineHits.get(startLine) || 0, Number(count || 0)));
      if (Number(count || 0) === 0) {
        uncoveredStatements.push({
          id,
          line: startLine,
          endLine: loc?.end?.line || startLine,
        });
      }
    }

    const uncoveredLines = Array.from(lineHits.entries())
      .filter(([, hits]) => hits === 0)
      .map(([line]) => line);

    const uncoveredBranches = [];
    for (const [id, counts] of Object.entries(entry.b || {})) {
      if (!Array.isArray(counts)) continue;
      const bMeta = entry.branchMap?.[id] || {};
      counts.forEach((count, idx) => {
        if (Number(count || 0) === 0) {
          const loc = bMeta.locations?.[idx] || bMeta.loc;
          uncoveredBranches.push({
            id,
            index: idx,
            type: bMeta.type || null,
            line: loc?.start?.line || bMeta.line || bMeta.loc?.start?.line || 0,
          });
        }
      });
    }

    const uncoveredFunctions = [];
    for (const [id, count] of Object.entries(entry.f || {})) {
      if (Number(count || 0) === 0) {
        const fnMeta = entry.fnMap?.[id] || {};
        uncoveredFunctions.push({
          id,
          name: fnMeta.name || "(anonymous)",
          line: fnMeta.decl?.start?.line || fnMeta.loc?.start?.line || fnMeta.line || 0,
          endLine: fnMeta.loc?.end?.line || fnMeta.decl?.end?.line || 0,
        });
      }
    }

    const absPath =
      (path.isAbsolute(rawPath) && fs.existsSync(rawPath) ? rawPath : null) ||
      resolveSourceFileOnDisk(rootDir, relPath);

    const analyzed = analyzeSingleFileGaps({
      filePath: relPath,
      absPath,
      counters,
      uncoveredLines,
      uncoveredBranches,
      uncoveredFunctions,
      uncoveredStatements,
      pillar,
      maxItems: maxItemsPerFile,
    });
    if (analyzed) {
      fileGaps.push(analyzed);
    }
  }

  fileGaps.sort((a, b) => a.avgPct - b.avgPct || a.filePath.localeCompare(b.filePath));

  return {
    pillar,
    filesWithGapsCount: fileGaps.length,
    summaryText: buildExecutiveGapSummaryText(fileGaps, pillar),
    files: fileGaps,
  };
};

/**
 * Explain uncovered code gaps from a System Test `systemMeasurement` / `coverageSummary` object
 * containing `tiers.{frontend,backend}.files`.
 */
export const explainSystemCoverageGaps = ({
  measurement,
  rootDir = null,
  maxItemsPerFile = 6,
} = {}) => {
  const tiers = measurement?.tiers || {};
  const hasMeasuredTier = Object.values(tiers).some(
    (t) => t?.status === "MEASURED" && Array.isArray(t?.files),
  );
  if (!hasMeasuredTier) return null;

  const fileGaps = [];
  for (const [tierKey, tierVal] of Object.entries(tiers)) {
    if (!tierVal || !Array.isArray(tierVal.files)) continue;
    for (const f of tierVal.files) {
      const filePath = normalizeSlash(f.path || f.filePath);
      if (!filePath) continue;
      const absPath = resolveSourceFileOnDisk(rootDir, filePath);
      const analyzed = analyzeSingleFileGaps({
        filePath,
        absPath,
        counters: f.counters || null,
        uncoveredLines: f.uncoveredLines || [],
        uncoveredBranches: f.uncoveredBranches || [],
        uncoveredFunctions: f.uncoveredFunctions || [],
        uncoveredStatements: f.uncoveredStatements || [],
        pillar: "system",
        tier: tierKey,
        maxItems: maxItemsPerFile,
      });
      if (analyzed) {
        fileGaps.push(analyzed);
      }
    }
  }

  fileGaps.sort((a, b) => a.avgPct - b.avgPct || a.filePath.localeCompare(b.filePath));

  return {
    pillar: "system",
    filesWithGapsCount: fileGaps.length,
    summaryText: buildExecutiveGapSummaryText(fileGaps, "system"),
    files: fileGaps,
  };
};

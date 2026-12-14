import { useState, useMemo } from "react";
import {
  GitBranch,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  XCircle,
  Circle,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { cleanDisplayPath } from "./CoverageTypeDashboard.jsx";
import {
  getTestableUnitFunctions,
  isTrivialCallbackFunctionName,
  isUnitTestFailed,
  isUnitTestPassed,
  matchUnitTestToFunctions,
} from "../../../../shared/unitTestCaseCoverage.js";

const STATUS_META = {
  COVERED: {
    label: "Covered",
    pillClass: "bg-emerald-500/10 text-emerald-300 border-emerald-500/30",
    tabIdleClass:
      "bg-emerald-500/[0.06] text-emerald-300/90 border-emerald-500/25 hover:bg-emerald-500/15",
    tabActiveClass:
      "bg-emerald-500/20 text-emerald-200 border-emerald-400/70 font-semibold",
    nodeClass: "bg-emerald-500/10 border-emerald-500/40 text-emerald-300",
    lineClass: "bg-emerald-500/70",
    arrowClass: "text-emerald-400",
    Icon: CheckCircle2,
  },
  PARTIAL: {
    label: "Partial",
    pillClass: "bg-amber-500/10 text-amber-300 border-amber-500/30",
    tabIdleClass:
      "bg-amber-500/[0.07] text-amber-300/90 border-amber-500/25 hover:bg-amber-500/15",
    tabActiveClass:
      "bg-amber-500/20 text-amber-200 border-amber-400/70 font-semibold",
    nodeClass: "bg-amber-500/10 border-amber-500/45 text-amber-300",
    lineClass: "bg-amber-500/70",
    arrowClass: "text-amber-400",
    Icon: AlertTriangle,
  },
  FAILED: {
    label: "Failed",
    pillClass: "bg-rose-500/10 text-rose-300 border-rose-500/35",
    tabIdleClass:
      "bg-rose-500/[0.08] text-rose-300/90 border-rose-500/30 hover:bg-rose-500/15",
    tabActiveClass:
      "bg-rose-500/20 text-rose-200 border-rose-400/75 font-semibold",
    nodeClass: "bg-rose-500/12 border-rose-500/50 text-rose-300",
    lineClass: "bg-rose-500/75",
    arrowClass: "text-rose-400",
    Icon: XCircle,
  },
  UNCOVERED: {
    label: "Uncovered",
    pillClass:
      "bg-[var(--color-surface-secondary)] text-[var(--color-text-muted)] border-[var(--color-border)]",
    tabIdleClass:
      "bg-[var(--color-surface)] text-[var(--color-text-muted)] border-[var(--color-border)] hover:text-[var(--color-text-secondary)] hover:border-[var(--color-border-strong)]",
    tabActiveClass:
      "bg-[var(--color-surface-secondary)] text-[var(--color-text)] border-[var(--color-text-muted)] font-semibold",
    nodeClass:
      "bg-[var(--color-surface-secondary)] border-dashed border-[var(--color-border-strong)] text-[var(--color-text-muted)]",
    lineClass: "bg-[var(--color-border)]",
    arrowClass: "text-[var(--color-text-muted)]",
    Icon: Circle,
  },
};

function resolveInfeasibleMeta(branch, fileCoverage) {
  const infeasibleMeta =
    branch.infeasibleMeta ||
    (fileCoverage?.infeasibleBranches || []).find(
      (ib) =>
        ib.line === branch.line ||
        (ib.startLine <= branch.line && ib.endLine >= branch.line),
    ) ||
    (fileCoverage?.infeasibleCode || []).find(
      (ic) =>
        ic.line === branch.line ||
        (ic.startLine <= branch.line && ic.endLine >= branch.line),
    );
  const isBranchInfeasible = Boolean(branch.isInfeasible || infeasibleMeta);
  const affectsBranch = infeasibleMeta?.affectsBranch;
  const guardJustification =
    infeasibleMeta?.actionableJustification ||
    infeasibleMeta?.justification ||
    "Defensive guard verified as unreachable/infeasible";
  return { isBranchInfeasible, affectsBranch, guardJustification };
}

function isPathInfeasible(
  pathObj,
  pathIdx,
  isCovered,
  { isBranchInfeasible, affectsBranch },
) {
  if (isCovered) return false;
  const pType = String(pathObj?.type || "").toLowerCase();
  const isTrueSide = pType === "true" || pathIdx === 0;
  const isFalseSide = pType === "false" || pathIdx === 1;
  if (isTrueSide && pathObj?.isTrueInfeasible) return true;
  if (isFalseSide && pathObj?.isFalseInfeasible) return true;
  if (!isBranchInfeasible) return false;
  if (!affectsBranch || affectsBranch === "BOTH") return true;
  if (affectsBranch === "TRUE_BRANCH") return isTrueSide;
  if (affectsBranch === "FALSE_BRANCH") return isFalseSide;
  return false;
}

export default function FileBranchCFGView({
  filePath,
  fileCoverage,
  unitFile = null,
  onSuggestTestcase,
}) {
  const branches = useMemo(() => fileCoverage?.branches || [], [fileCoverage]);
  const covFunctions = useMemo(
    () => fileCoverage?.functions || [],
    [fileCoverage],
  );
  const failedLineSet = useMemo(() => {
    const map = new Map();
    const linesMap = fileCoverage?.lines || {};
    for (const [lineKey, info] of Object.entries(linesMap)) {
      if (info?.status === "failed") {
        map.set(
          Number(lineKey),
          info.error || info.details || "Assertion failed",
        );
      }
    }
    const rawFailed = fileCoverage?.failedLines;
    if (Array.isArray(rawFailed)) {
      for (const ln of rawFailed) {
        const num = Number(ln);
        if (num > 0 && !map.has(num)) map.set(num, "Assertion failed");
      }
    } else if (rawFailed && typeof rawFailed === "object") {
      for (const [ln, detail] of Object.entries(rawFailed)) {
        const num = Number(ln);
        if (num > 0) {
          map.set(num, detail?.message || detail?.error || "Assertion failed");
        }
      }
    }
    return map;
  }, [fileCoverage]);

  const functionsWithCfg = useMemo(() => {
    const unitSource = unitFile || fileCoverage || {};
    const unitTestCases = Array.isArray(unitFile?.testCases)
      ? unitFile.testCases
      : [];
    const matrixFunctions = unitFile?.caseCov?.functionCoverage?.functions;

    let baseFunctions;
    if (Array.isArray(matrixFunctions) && matrixFunctions.length > 0) {
      baseFunctions = matrixFunctions.map((fn) => ({ ...fn }));
    } else if (
      Array.isArray(unitFile?.functions) &&
      unitFile.functions.length > 0
    ) {
      baseFunctions = getTestableUnitFunctions(
        unitSource,
        unitFile.functions,
        unitTestCases,
      );
    } else {
      const filteredCov = covFunctions.filter(
        (fn) => !isTrivialCallbackFunctionName(fn.realName || fn.name),
      );
      baseFunctions =
        filteredCov.length > 0
          ? filteredCov
          : getTestableUnitFunctions(unitSource, covFunctions, unitTestCases);
    }

    if (baseFunctions.length === 0) {
      const allFailReasons = [...failedLineSet.values()];
      const failedTests = unitTestCases.filter(isUnitTestFailed);
      const passedTests = unitTestCases.filter(isUnitTestPassed);
      let coveredPaths = 0;
      let totalPaths = 0;
      let actionableUncovered = 0;
      for (const b of branches) {
        const inf = resolveInfeasibleMeta(b, fileCoverage);
        const paths = b.paths || [];
        for (let idx = 0; idx < paths.length; idx++) {
          const p = paths[idx];
          const cov = (p?.hits || 0) > 0;
          const infeas = isPathInfeasible(p, idx, cov, inf);
          totalPaths += 1;
          if (cov) coveredPaths += 1;
          else if (!infeas) actionableUncovered += 1;
        }
      }
      const isFailed = failedTests.length > 0 || allFailReasons.length > 0;
      const linesPct = Number(
        fileCoverage?.summary?.linesPct ?? unitSource?.linesPct ?? 0,
      );
      const status = isFailed
        ? "FAILED"
        : totalPaths > 0
          ? actionableUncovered === 0
            ? "COVERED"
            : coveredPaths > 0
              ? "PARTIAL"
              : "UNCOVERED"
          : linesPct > 0 || passedTests.length > 0
            ? "COVERED"
            : "UNCOVERED";

      return [
        {
          key: `FILE:${filePath}`,
          name: cleanDisplayPath(filePath),
          startLine: 1,
          endLine: 9999,
          hits: Number(fileCoverage?.summary?.linesCovered || 0),
          branches,
          coveredPaths,
          totalPaths,
          actionableUncovered,
          status,
          failedMessages: allFailReasons,
          mappedTests: unitTestCases,
          failedTests,
          passedTests,
        },
      ];
    }

    const withBounds = baseFunctions.map((fn) => {
      const fnName = String(
        fn.functionName || fn.realName || fn.name || `function_${fn.id || ""}`,
      )
        .replace(/\(\)$/, "")
        .trim();
      const fnStart = Number(fn.startLine || fn.line || 1);
      const matchedCov =
        covFunctions.find(
          (cf) =>
            Number(cf.startLine || cf.line || 0) > 0 &&
            Math.abs(Number(cf.startLine || cf.line) - fnStart) <= 2,
        ) ||
        covFunctions.find(
          (cf) =>
            String(cf.realName || cf.name || "")
              .trim()
              .toLowerCase() === fnName.toLowerCase(),
        );
      const rawEnd = Number(fn.endLine || matchedCov?.endLine || 0);
      const hits = Math.max(
        Number(fn.hit ?? fn.hits ?? 0) || 0,
        Number(matchedCov?.hits ?? 0) || 0,
      );
      return {
        ...fn,
        key: fn.key || `FN:${fnName}:${fnStart}`,
        name: fnName,
        startLine: fnStart,
        explicitEnd: rawEnd >= fnStart ? rawEnd : 0,
        hits,
      };
    });

    const sortedStarts = withBounds
      .map((f) => f.startLine)
      .filter((n) => n > 0)
      .sort((a, b) => a - b);

    const mappedByFnKey = new Map();
    if (unitTestCases.length > 0) {
      for (const tc of unitTestCases) {
        const targets = matchUnitTestToFunctions(tc, withBounds);
        for (const target of targets) {
          if (!mappedByFnKey.has(target.key)) mappedByFnKey.set(target.key, []);
          mappedByFnKey.get(target.key).push(tc);
        }
      }
    }

    return withBounds.map((fn) => {
      const nextStart = sortedStarts.find((s) => s > fn.startLine);
      const fnEnd =
        fn.explicitEnd > 0 ? fn.explicitEnd : nextStart ? nextStart - 1 : 99999;

      const fnBranches = branches.filter(
        (b) =>
          Number(b.line || 0) >= fn.startLine && Number(b.line || 0) <= fnEnd,
      );

      let coveredPaths = 0;
      let totalPaths = 0;
      let actionableUncovered = 0;
      const failedLineErrors = [];

      for (const [ln, errMsg] of failedLineSet.entries()) {
        if (ln >= fn.startLine && ln <= fnEnd) {
          failedLineErrors.push({ line: ln, message: errMsg });
        }
      }

      for (const b of fnBranches) {
        const inf = resolveInfeasibleMeta(b, fileCoverage);
        const paths = b.paths || [];
        for (let idx = 0; idx < paths.length; idx++) {
          const p = paths[idx];
          const cov = (p?.hits || 0) > 0;
          const infeas = isPathInfeasible(p, idx, cov, inf);
          totalPaths += 1;
          if (cov) coveredPaths += 1;
          else if (!infeas) actionableUncovered += 1;
        }
      }

      const mappedTests = mappedByFnKey.get(fn.key) || [];
      const failedTests = mappedTests.filter(isUnitTestFailed);
      const passedTests = mappedTests.filter(isUnitTestPassed);
      const hasFailedFlag = Boolean(
        fn.failed || failedTests.length > 0 || failedLineErrors.length > 0,
      );

      const hasExecuted =
        fn.hits > 0 ||
        coveredPaths > 0 ||
        Boolean(fn.passed) ||
        passedTests.length > 0;

      let status = "UNCOVERED";
      if (hasFailedFlag) {
        status = "FAILED";
      } else if (totalPaths > 0) {
        if (actionableUncovered === 0 && (coveredPaths > 0 || hasExecuted)) {
          status = "COVERED";
        } else if (coveredPaths > 0) {
          status = "PARTIAL";
        } else {
          status = "UNCOVERED";
        }
      } else if (hasExecuted) {
        status = "COVERED";
      }

      const testFailureMessages = failedTests
        .flatMap((t) =>
          Array.isArray(t.failureMessages) && t.failureMessages.length > 0
            ? [String(t.failureMessages[0]).split("\n")[0]]
            : [`Test "${t.title || t.testName}" failed`],
        )
        .filter(Boolean);

      return {
        ...fn,
        endLine: fnEnd < 99999 ? fnEnd : null,
        branches: fnBranches,
        coveredPaths,
        totalPaths,
        actionableUncovered,
        status,
        mappedTests,
        failedTests,
        passedTests,
        failedLineErrors,
        failedMessages: [
          ...failedLineErrors.map((f) => `Line ${f.line}: ${f.message}`),
          ...testFailureMessages,
        ],
      };
    });
  }, [unitFile, fileCoverage, covFunctions, branches, filePath, failedLineSet]);

  const [selection, setSelection] = useState({ filePath, index: 0 });
  const selectedFnIndex = selection.filePath === filePath ? selection.index : 0;

  const safeIndex =
    selectedFnIndex < functionsWithCfg.length ? selectedFnIndex : 0;
  const activeFn = functionsWithCfg[safeIndex] || functionsWithCfg[0];
  const activeMeta = STATUS_META[activeFn?.status || "UNCOVERED"];
  const ActiveIcon = activeMeta.Icon;

  return (
    <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] overflow-hidden">
      {/* Header + Function Selector */}
      <div className="flex flex-col gap-2.5 px-4 py-3 bg-[var(--color-surface)] border-b border-[var(--color-border)]">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <GitBranch
              size={15}
              className="text-[var(--color-primary)] shrink-0"
            />
            <span className="text-xs font-semibold text-[var(--color-text)] font-mono truncate">
              Control Flow Graph (CFG) — {cleanDisplayPath(filePath)}
            </span>
          </div>

          {/* 4-State Legend */}
          <div className="flex items-center gap-3 text-[10px] font-mono text-[var(--color-text-muted)]">
            <span className="inline-flex items-center gap-1 text-emerald-300">
              <span className="w-2 h-2 rounded-full bg-emerald-400" />
              Covered
            </span>
            <span className="inline-flex items-center gap-1 text-amber-300">
              <span className="w-2 h-2 rounded-full bg-amber-400" />
              Partial
            </span>
            <span className="inline-flex items-center gap-1 text-rose-300">
              <span className="w-2 h-2 rounded-full bg-rose-400" />
              Failed
            </span>
            <span className="inline-flex items-center gap-1 text-[var(--color-text-muted)]">
              <span className="w-2 h-2 rounded-full border border-[var(--color-border-strong)]" />
              Uncovered
            </span>
          </div>
        </div>

        {/* Unit Function Tabs */}
        {functionsWithCfg.length > 0 && (
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-[11px] font-mono text-[var(--color-text-muted)] mr-0.5">
              Unit Functions ({functionsWithCfg.length}):
            </span>
            {functionsWithCfg.map((fn, idx) => {
              const isSelected = idx === safeIndex;
              const meta = STATUS_META[fn.status] || STATUS_META.UNCOVERED;
              const FnIcon = meta.Icon;
              const badgeSuffix =
                fn.totalPaths > 0
                  ? `${fn.coveredPaths}/${fn.totalPaths} paths`
                  : fn.status === "FAILED"
                    ? "failed"
                    : `${fn.hits} hits`;
              return (
                <button
                  key={fn.key || idx}
                  type="button"
                  onClick={() => setSelection({ filePath, index: idx })}
                  title={`${fn.name}() — ${meta.label}${fn.startLine ? ` (line ${fn.startLine})` : ""} · ${badgeSuffix}`}
                  className={`inline-flex items-center gap-1.5 text-[11px] font-mono tabular-nums px-2 py-1 rounded-md border cursor-pointer transition-colors duration-150 ${
                    isSelected ? meta.tabActiveClass : meta.tabIdleClass
                  }`}
                >
                  <FnIcon size={11} className="shrink-0" />
                  <span>{fn.name}()</span>
                  <span className="text-[10px] opacity-75">{badgeSuffix}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Active Function Runtime Status Summary Bar */}
      {activeFn && (
        <div className="px-4 py-2 border-b border-[var(--color-border)] bg-[var(--color-surface-secondary)]/50 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
          <div className="flex items-center gap-2 flex-wrap">
            <span
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-medium ${activeMeta.pillClass}`}
            >
              <ActiveIcon size={12} />
              <span>
                {activeFn.status === "PARTIAL" && activeFn.totalPaths > 0
                  ? `Partial (${activeFn.coveredPaths}/${activeFn.totalPaths})`
                  : activeMeta.label}
              </span>
            </span>
            <span className="text-[var(--color-text)] font-semibold">
              {activeFn.name}()
            </span>
            {activeFn.startLine && (
              <span className="text-[var(--color-text-muted)]">
                L{activeFn.startLine}
                {activeFn.endLine ? `–${activeFn.endLine}` : ""}
              </span>
            )}
            <span className="text-[var(--color-text-muted)]">
              · {activeFn.hits} {activeFn.hits === 1 ? "hit" : "hits"}
            </span>
            {activeFn.totalPaths > 0 && (
              <span className="text-[var(--color-text-muted)]">
                · {activeFn.coveredPaths}/{activeFn.totalPaths} branch paths
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {activeFn.passedTests?.length > 0 && (
              <span className="text-emerald-300">
                {activeFn.passedTests.length} passed
              </span>
            )}
            {activeFn.failedTests?.length > 0 && (
              <span className="text-rose-300">
                {activeFn.failedTests.length} failed
              </span>
            )}
            {activeFn.status !== "COVERED" && onSuggestTestcase && (
              <button
                type="button"
                onClick={() => onSuggestTestcase(filePath)}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[var(--color-primary)] hover:bg-[var(--color-primary-hover)] text-white text-[11px] font-sans font-medium cursor-pointer transition-colors duration-150"
              >
                <Sparkles size={11} />
                <span>Suggest test</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Failure Diagnostic Banner (when tests failed in this function) */}
      {activeFn?.status === "FAILED" && activeFn.failedMessages?.length > 0 && (
        <div className="mx-6 mt-4 rounded-md border border-rose-500/35 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200 flex items-start gap-2">
          <AlertCircle size={14} className="text-rose-400 shrink-0 mt-0.5" />
          <div className="space-y-0.5 font-mono text-[11px]">
            <div className="font-semibold text-rose-300">
              Runtime assertion failure in {activeFn.name}()
            </div>
            {activeFn.failedMessages.slice(0, 3).map((msg, i) => (
              <div key={i} className="text-rose-200/90 break-words">
                {msg}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* CFG Graph Canvas */}
      <div className="p-6 flex flex-col items-center gap-3 bg-[var(--color-bg)]">
        {/* Function Entry Node */}
        <div
          className={`px-5 py-2 rounded-md border text-xs font-bold font-mono text-center min-w-[170px] ${activeMeta.nodeClass}`}
        >
          {activeFn?.name || "function"}()
        </div>

        {/* Entry Connector */}
        <div className="flex flex-col items-center">
          <div
            className={`w-[2px] h-4 ${
              activeFn?.status === "UNCOVERED"
                ? "border-l-2 border-dashed border-[var(--color-border-strong)] bg-transparent w-0"
                : activeMeta.lineClass
            }`}
          />
          <div className={`text-[10px] -mt-1 ${activeMeta.arrowClass}`}>▼</div>
        </div>

        {/* Branches Flow */}
        {activeFn?.branches && activeFn.branches.length > 0 ? (
          activeFn.branches.map((branch, bIdx) => {
            const inf = resolveInfeasibleMeta(branch, fileCoverage);
            const rawPaths =
              Array.isArray(branch.paths) && branch.paths.length > 0
                ? branch.paths
                : [
                    { index: 0, type: "True", hits: 0, codeSnippet: "true" },
                    { index: 1, type: "False", hits: 0, codeSnippet: "false" },
                  ];

            const branchHasFailedLine = failedLineSet.has(Number(branch.line));
            let branchCoveredCount = 0;
            let branchActionableUncovered = 0;
            let branchHasFailedPath = branchHasFailedLine;

            const enrichedPaths = rawPaths.map((p, idx) => {
              const hits = Number(p?.hits || 0);
              const covered = hits > 0;
              const pathLine = Number(p?.startLine || branch.line || 0);
              const pathFailed =
                failedLineSet.has(pathLine) || (branchHasFailedLine && covered);
              const infeasible = isPathInfeasible(p, idx, covered, inf);

              if (pathFailed) branchHasFailedPath = true;
              if (covered) branchCoveredCount += 1;
              else if (!infeasible) branchActionableUncovered += 1;

              const pathState = pathFailed
                ? "FAILED"
                : covered
                  ? "COVERED"
                  : infeasible
                    ? "INFEASIBLE"
                    : "UNCOVERED";

              const snippet =
                p?.codeSnippet
                  ?.replace(/^return\s+/, "")
                  ?.replace(/;$/, "")
                  .trim() ||
                p?.label ||
                p?.type ||
                `Path #${idx + 1}`;

              return { ...p, hits, pathState, snippet, pathLine };
            });

            const branchStatus = branchHasFailedPath
              ? "FAILED"
              : branchActionableUncovered === 0 && branchCoveredCount > 0
                ? "COVERED"
                : branchCoveredCount > 0
                  ? "PARTIAL"
                  : "UNCOVERED";
            const branchMeta = STATUS_META[branchStatus];

            let condText =
              branch.condition || branch.fullConditionText || "condition";
            if (!condText.endsWith("?")) condText += " ?";

            const gridColsClass =
              enrichedPaths.length >= 3
                ? "grid-cols-1 sm:grid-cols-2 md:grid-cols-3"
                : enrichedPaths.length === 1
                  ? "grid-cols-1 max-w-[260px]"
                  : "grid-cols-2";

            return (
              <div
                key={branch.id || bIdx}
                className="flex flex-col items-center w-full max-w-[660px]"
              >
                {/* Decision Condition Node */}
                <div
                  className={`px-4 py-2 rounded-md border text-xs font-semibold font-mono text-center min-w-[180px] max-w-full ${branchMeta.nodeClass}`}
                >
                  <div className="flex items-center justify-center gap-2 flex-wrap">
                    <span className="break-all">{condText}</span>
                    <span className="text-[10px] opacity-80 tabular-nums shrink-0">
                      (L{branch.line} · {branchCoveredCount}/
                      {enrichedPaths.length})
                    </span>
                  </div>
                </div>

                {/* Split Paths */}
                <div className={`grid gap-6 w-full mt-2 ${gridColsClass}`}>
                  {enrichedPaths.map((p, pIdx) => {
                    const isCov = p.pathState === "COVERED";
                    const isFail = p.pathState === "FAILED";
                    const isInfeas = p.pathState === "INFEASIBLE";

                    const labelColor = isFail
                      ? "text-rose-300"
                      : isCov
                        ? "text-emerald-300"
                        : isInfeas
                          ? "text-amber-300"
                          : "text-[var(--color-text-muted)]";

                    const connectorEl =
                      isCov || isFail ? (
                        <div
                          className={`w-[2px] h-4 ${
                            isFail ? "bg-rose-500/80" : "bg-emerald-500/75"
                          }`}
                        />
                      ) : (
                        <div
                          className={`w-0 h-4 border-l-2 border-dashed ${
                            isInfeas
                              ? "border-amber-500/70"
                              : "border-[var(--color-border-strong)]"
                          }`}
                        />
                      );

                    const boxStyle = isFail
                      ? "bg-rose-500/12 border border-rose-500/50 text-rose-200"
                      : isCov
                        ? "bg-emerald-500/10 border border-emerald-500/35 text-emerald-300"
                        : isInfeas
                          ? "bg-amber-500/10 border border-dashed border-amber-500/50 text-amber-300"
                          : "bg-[var(--color-surface)] border border-dashed border-[var(--color-border-strong)] text-[var(--color-text-muted)]";

                    return (
                      <div key={pIdx} className="flex flex-col items-center">
                        <div
                          className={`flex items-center gap-1.5 text-[11px] font-bold font-mono mb-1 ${labelColor}`}
                          title={isInfeas ? inf.guardJustification : undefined}
                        >
                          <span>
                            {String(p.type || `Path ${pIdx + 1}`).toUpperCase()}
                          </span>
                          {isFail ? (
                            <span className="inline-flex items-center gap-1 text-[10px] font-medium">
                              <XCircle size={11} />
                              <span>failed ({p.hits} hits)</span>
                            </span>
                          ) : isCov ? (
                            <span className="inline-flex items-center gap-1 text-[10px] font-normal text-emerald-300/85 tabular-nums">
                              <CheckCircle2 size={11} />
                              <span>({p.hits} hits)</span>
                            </span>
                          ) : isInfeas ? (
                            <span className="inline-flex items-center gap-1 text-[10px] font-sans font-medium text-amber-300">
                              <ShieldCheck size={11} />
                              <span>Infeasible guard</span>
                            </span>
                          ) : (
                            <span className="text-[10px] font-normal text-[var(--color-text-muted)] tabular-nums">
                              (0 hits · uncovered)
                            </span>
                          )}
                        </div>

                        {connectorEl}
                        <div className={`text-[10px] -mt-1 ${labelColor}`}>
                          ▼
                        </div>

                        <div
                          className={`mt-1 px-3 py-2 rounded-md font-mono text-xs text-center w-[92%] min-h-[38px] flex items-center justify-center break-words ${boxStyle}`}
                          title={
                            isInfeas
                              ? inf.guardJustification
                              : isFail
                                ? failedLineSet.get(p.pathLine) ||
                                  "Assertion failed"
                                : undefined
                          }
                        >
                          {p.snippet}
                        </div>

                        {/* Connector line down to merge */}
                        {isCov || isFail ? (
                          <div
                            className={`w-[2px] h-4 mt-1 ${
                              isFail ? "bg-rose-500/60" : "bg-emerald-500/60"
                            }`}
                          />
                        ) : (
                          <div className="w-0 h-4 mt-1 border-l-2 border-dashed border-[var(--color-border)]" />
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* Uncovered Reason / Infeasible Note */}
                {branchActionableUncovered > 0 ? (
                  <div className="mt-2 flex flex-col items-center gap-1">
                    {(branch.uncoverageReason || branch.reason) && (
                      <div className="px-2.5 py-1 rounded-md bg-amber-500/10 border border-amber-500/30 text-amber-300 text-[11px] max-w-[520px] text-center">
                        <span className="font-semibold">Why uncovered:</span>{" "}
                        {branch.uncoverageReason || branch.reason}
                      </div>
                    )}
                    {bIdx < activeFn.branches.length - 1 && (
                      <div className="w-[2px] h-4 bg-[var(--color-border)]" />
                    )}
                  </div>
                ) : branchCoveredCount < enrichedPaths.length &&
                  inf.isBranchInfeasible ? (
                  <div className="mt-2 flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-amber-500/10 border border-amber-500/25 text-amber-300 text-[11px]">
                    <ShieldCheck size={12} />
                    <span>
                      Remaining path verified as defensive/infeasible guard
                    </span>
                  </div>
                ) : bIdx < activeFn.branches.length - 1 ? (
                  <div className="w-[2px] h-4 bg-emerald-500/50 mt-1" />
                ) : null}
              </div>
            );
          })
        ) : (
          /* Branchless Sequential Function Node */
          <div
            className={`px-4 py-2.5 rounded-md border text-xs font-mono flex items-center gap-2 ${
              activeFn?.status === "FAILED"
                ? "bg-rose-500/12 border-rose-500/50 text-rose-200"
                : activeFn?.status === "COVERED"
                  ? "bg-emerald-500/10 border-emerald-500/35 text-emerald-300"
                  : "bg-[var(--color-surface)] border-dashed border-[var(--color-border-strong)] text-[var(--color-text-muted)]"
            }`}
          >
            <ActiveIcon size={13} />
            <span>
              {activeFn?.status === "FAILED"
                ? `Sequential execution failed (${activeFn.hits} hits)`
                : activeFn?.status === "COVERED"
                  ? `Sequential execution covered (${activeFn.hits} ${activeFn.hits === 1 ? "hit" : "hits"} · No conditional branches)`
                  : "Sequential execution not reached (0 hits · No conditional branches)"}
            </span>
          </div>
        )}

        {/* Merge Arrow to Return */}
        <div className="flex flex-col items-center -mt-1">
          <div
            className={`w-[2px] h-4 ${
              activeFn?.status === "UNCOVERED"
                ? "border-l-2 border-dashed border-[var(--color-border-strong)] bg-transparent w-0"
                : activeMeta.lineClass
            }`}
          />
          <div className={`text-[10px] -mt-1 ${activeMeta.arrowClass}`}>▼</div>
        </div>

        {/* Exit / Return Node */}
        <div
          className={`px-6 py-1.5 rounded-md border text-xs font-bold font-mono text-center min-w-[140px] ${activeMeta.nodeClass}`}
        >
          {activeFn?.status === "FAILED"
            ? "exit / failed"
            : activeFn?.status === "PARTIAL"
              ? "return (partial)"
              : activeFn?.status === "UNCOVERED"
                ? "return (not reached)"
                : "return"}
        </div>
      </div>
    </div>
  );
}

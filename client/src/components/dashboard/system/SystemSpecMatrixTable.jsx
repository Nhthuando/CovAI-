import React, { forwardRef, useEffect, useImperativeHandle, useMemo, useState } from "react";
import { Skeleton } from "../../common/Skeleton.jsx";
import {
  loadMatrixSelection,
  saveMatrixSelection,
  toggleParentSelection,
  toggleAllParentsSelection,
  toggleChildSelection,
} from "../../../lib/matrixSelectionStorage.js";
import {
  Search,
  ChevronRight,
  ChevronDown,
  Play,
  Plus,
  ScanSearch,
  Edit3,
  Code2,
  Trash2,
  CheckCircle2,
  XCircle,
  Loader2,
  ChevronsUpDown,
  Check,
  AlertTriangle,
  RefreshCw,
  Wrench,
  Layers,
  Radar,
  Terminal,
} from "lucide-react";
import {
  getSystemGroupCaseCoverage,
  summarizeSystemFailure,
} from "./systemCaseCoverage.js";
import { TEST_UI } from "../shared/testingUiTokens.js";

function systemScenarioAnnotationKey(sc, idx) {
  return String(
    sc?.id || `${sc?.filePath || sc?.testFile || "spec"}::${sc?.title || idx}`,
  );
}

function normalizeStatus(status = "") {
  const s = String(status || "").toUpperCase();
  if (s === "PASS" || s === "PASSED" || s === "SUCCESS") return "PASS";
  if (s === "FAIL" || s === "FAILED" || s === "ERROR" || s === "TIMEDOUT" || s === "INTERRUPTED") {
    return "FAIL";
  }
  if (s === "FLAKY") return "FLAKY";
  return "NOT_RUN";
}

function resolveSystemOrigin(sc = {}) {
  const upper = String(sc?.origin || "").toUpperCase();
  const source = String(
    sc?.source || sc?.generationSource || sc?.generatedBy || "",
  ).toUpperCase();
  if (
    upper === "AI" ||
    upper === "AI_GENERATED" ||
    upper === "AI_DRAFT" ||
    source.includes("AI") ||
    Boolean(sc?.aiTestId || sc?.draftId) ||
    /(?:^|\/)covai-[^/]+\.(?:spec|cy)\./i.test(
      String(sc?.testFile || sc?.filePath || ""),
    )
  ) {
    return "AI";
  }
  return "PROJECT_EXISTING";
}

const CASE_TAGS = { HAPPY: "Happy", EDGE: "Edge", AUTH: "Auth", ERROR: "Error" };
function caseTag(sc) {
  const key = String(sc.caseKey || "").toUpperCase();
  if (CASE_TAGS[key]) return CASE_TAGS[key];
  const label = String(sc.caseLabel || "").toLowerCase();
  if (label.startsWith("happy")) return "Happy";
  if (label.startsWith("edge")) return "Edge";
  if (label.includes("auth")) return "Auth";
  if (label.startsWith("error")) return "Error";
  return null;
}

function formatDuration(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return null;
  return value < 1000 ? `${Math.round(value)}ms` : `${(value / 1000).toFixed(1)}s`;
}

function getGroupStatus(group, caseCov = null) {
  const scenarios = group.scenarios || [];
  if (scenarios.some((sc) => normalizeStatus(sc.status) === "FAIL")) return "FAIL";
  if (scenarios.some((sc) => normalizeStatus(sc.status) === "FLAKY")) return "FLAKY";
  const passedCount = scenarios.filter((sc) => normalizeStatus(sc.status) === "PASS").length;
  if (passedCount > 0) {
    if (caseCov && caseCov.totalRequired > 0 && caseCov.passedCasesCount < caseCov.totalRequired) {
      return "PARTIAL";
    }
    if (passedCount < scenarios.length) return "PARTIAL";
    return "PASS";
  }
  return "UNCOVERED";
}

const SystemSpecMatrixTable = forwardRef(function SystemSpecMatrixTable(
  {
    snapshotId = null,
    specGroups = [],
    e2eDiscovery = null,
    loading = false,
    syncingCatalog = false,
    runningTarget = null,
    fixingTarget = null,
    deletingTarget = null,
    canRunTests = true,
    canEditTests = true,
    canUseAi = true,
    onSyncCatalog,
    onGenerateAll,
    onGenerateSelected,
    onRunSelectedFiles,
    onRunSelectedScenarios,
    onRunSpecFile,
    onOpenAddTest,
    onOpenEditScenario,
    onDeleteScenario,
    onDeleteSelectedScenarios = null,
    onAIFixScenario,
    onOpenSpecFile,
    pendingOpsCount = 0,
    isApplyingPending = false,
    onApplyPendingChanges = null,
    pendingDraftCount = 0,
    canApplyDraft = false,
    applyingDraft = false,
    onApplyDraft = null,
    onSelectionChange = null,
  },
  ref,
) {
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("ALL");
  const [expandedKeys, setExpandedKeys] = useState(() => new Set());
  const [selectedFiles, setSelectedFiles] = useState(
    () => loadMatrixSelection("system", snapshotId).parents,
  );
  const [selectedScenarioKeys, setSelectedScenarioKeys] = useState(
    () => loadMatrixSelection("system", snapshotId).children,
  );

  useEffect(() => {
    saveMatrixSelection("system", snapshotId, selectedFiles, selectedScenarioKeys);
  }, [snapshotId, selectedFiles, selectedScenarioKeys]);

  const enrichedGroups = useMemo(() => {
    return (specGroups || []).map((group) => {
      const scenarios = group.scenarios || [];
      const caseCov = getSystemGroupCaseCoverage(group, scenarios);
      const coverageRatio =
        caseCov.totalRequired > 0
          ? caseCov.coveredCount / caseCov.totalRequired
          : 0;
      const annotatedScenarios = scenarios.map((sc, idx) => {
        const ann =
          caseCov.scenarioAnnotations?.[systemScenarioAnnotationKey(sc, idx)] || {};
        return {
          ...sc,
          origin: resolveSystemOrigin(sc),
          caseLabel: ann.caseLabel || ann.caseKey || "Flow",
          badgeType: ann.badgeType || "OPTIONAL",
          badgeLabel: ann.badgeLabel || ann.caseLabel || "Flow",
          isCoveredForCase: String(ann.badgeType || "").startsWith("PRIMARY_"),
          isDuplicateCase: ann.badgeType === "DUPLICATE",
        };
      });
      const groupStatus = getGroupStatus(group, caseCov);
      return {
        ...group,
        annotatedScenarios,
        caseCov: { ...caseCov, coverageRatio },
        groupStatus,
      };
    });
  }, [specGroups]);

  const scenarioSelectionKey = (sc, group) =>
    `${sc.testFile || group.filePath}::${sc.title || sc.id}`;

  const filteredGroups = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return enrichedGroups.filter((group) => {
      if (statusFilter !== "ALL" && group.groupStatus !== statusFilter) {
        return false;
      }
      if (!q) return true;
      if (
        String(group.filePath || "").toLowerCase().includes(q) ||
        String(group.screenName || group.displayName || "").toLowerCase().includes(q) ||
        String(group.featureName || "").toLowerCase().includes(q) ||
        String(group.targetRoute || "").toLowerCase().includes(q)
      ) {
        return true;
      }
      return (group.annotatedScenarios || []).some(
        (sc) =>
          String(sc.title || "").toLowerCase().includes(q) ||
          String(sc.testFile || "").toLowerCase().includes(q) ||
          String(sc.caseLabel || "").toLowerCase().includes(q),
      );
    });
  }, [enrichedGroups, statusFilter, searchQuery]);

  const allExpanded =
    filteredGroups.length > 0 && filteredGroups.every((g) => expandedKeys.has(g.key));

  const toggleExpandAll = () => {
    if (allExpanded) {
      setExpandedKeys(new Set());
    } else {
      setExpandedKeys(new Set(filteredGroups.map((g) => g.key)));
    }
  };

  const toggleExpand = (key) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleSelectFile = (filePath) => {
    const targetGroup = enrichedGroups.find((g) => g.filePath === filePath);
    const next = toggleParentSelection({
      parentKey: filePath,
      childKeys: (targetGroup?.annotatedScenarios || []).map((sc) =>
        scenarioSelectionKey(sc, targetGroup),
      ),
      parents: selectedFiles,
      children: selectedScenarioKeys,
    });
    setSelectedFiles(next.parents);
    setSelectedScenarioKeys(next.children);
  };

  const selectableGroups = filteredGroups.filter((group) => group.filePath);
  const allVisibleSelected =
    selectableGroups.length > 0 &&
    selectableGroups.every((group) => selectedFiles.has(group.filePath));

  const toggleSelectAllFiles = () => {
    const next = toggleAllParentsSelection({
      items: selectableGroups.map((group) => ({
        parentKey: group.filePath,
        childKeys: (group.annotatedScenarios || []).map((sc) =>
          scenarioSelectionKey(sc, group),
        ),
      })),
      allSelected: allVisibleSelected,
      parents: selectedFiles,
      children: selectedScenarioKeys,
    });
    setSelectedFiles(next.parents);
    setSelectedScenarioKeys(next.children);
  };

  const toggleSelectScenario = (sc, group) => {
    const next = toggleChildSelection({
      childKey: scenarioSelectionKey(sc, group),
      parentKey: group?.filePath || null,
      siblingKeys: (group?.annotatedScenarios || []).map((item) =>
        scenarioSelectionKey(item, group),
      ),
      parents: selectedFiles,
      children: selectedScenarioKeys,
    });
    setSelectedFiles(next.parents);
    setSelectedScenarioKeys(next.children);
  };

  const selectedGroupObjects = useMemo(
    () => enrichedGroups.filter((group) => selectedFiles.has(group.filePath)),
    [enrichedGroups, selectedFiles],
  );

  const selectedRunnableGroups = useMemo(
    () =>
      selectedGroupObjects.filter((group) =>
        group.isScreenRow
          ? (group.annotatedScenarios || []).length > 0
          : Boolean(group.filePath),
      ),
    [selectedGroupObjects],
  );

  const selectedScenarioObjects = useMemo(() => {
    const out = [];
    for (const group of enrichedGroups) {
      const parentSelected = Boolean(group.filePath && selectedFiles.has(group.filePath));
      for (const sc of group.annotatedScenarios || []) {
        if (parentSelected || selectedScenarioKeys.has(scenarioSelectionKey(sc, group))) {
          out.push({ ...sc, filePath: sc.testFile || group.filePath });
        }
      }
    }
    return out;
  }, [enrichedGroups, selectedFiles, selectedScenarioKeys]);

  useEffect(() => {
    if (!onSelectionChange) return;
    const files = Array.from(
      new Set(
        selectedScenarioObjects
          .map((s) => s.testFile || s.filePath)
          .filter(Boolean),
      ),
    );
    const titles = selectedScenarioObjects
      .map((s) => s.title || s.testName)
      .filter(Boolean);
    onSelectionChange({ files, titles });
  }, [onSelectionChange, selectedScenarioObjects]);

  useImperativeHandle(
    ref,
    () => ({
      selectAllGroups: () => {
        const parents = new Set();
        const children = new Set();
        for (const group of enrichedGroups) {
          if (!group?.filePath) continue;
          parents.add(group.filePath);
          for (const sc of group.annotatedScenarios || []) {
            children.add(scenarioSelectionKey(sc, group));
          }
        }
        setSelectedFiles(parents);
        setSelectedScenarioKeys(children);
        saveMatrixSelection("system", snapshotId, parents, children);
      },
      clearSelection: () => {
        const parents = new Set();
        const children = new Set();
        setSelectedFiles(parents);
        setSelectedScenarioKeys(children);
        saveMatrixSelection("system", snapshotId, parents, children);
      },
      pruneSelection: (removedItems = []) => {
        const removedKeys = new Set();
        for (const entry of removedItems) {
          const sc = entry?.scenario || entry?.sc || entry;
          const group = entry?.group;
          if (!sc) continue;
          const filePath = sc.testFile || sc.filePath || group?.filePath;
          const title = sc.title || sc.testName || sc.id;
          if (filePath && title) {
            removedKeys.add(`${filePath}::${title}`);
          }
          if (group?.filePath && title) {
            removedKeys.add(`${group.filePath}::${title}`);
          }
        }
        setSelectedScenarioKeys((prev) => {
          const next = new Set(
            Array.from(prev).filter((key) => !removedKeys.has(key)),
          );
          saveMatrixSelection("system", snapshotId, selectedFiles, next);
          return next;
        });
      },
      getSelectedScope: () => ({
        files: Array.from(
          new Set(
            selectedScenarioObjects
              .map((s) => s.testFile || s.filePath)
              .filter(Boolean),
          ),
        ),
        titles: selectedScenarioObjects
          .map((s) => s.title || s.testName)
          .filter(Boolean),
      }),
    }),
    [enrichedGroups, selectedScenarioObjects, selectedFiles, snapshotId],
  );

  const isAiOrTempSystemScenario = (sc) => {
    if (!sc) return false;
    return Boolean(sc.stagedTemp || resolveSystemOrigin(sc) === "AI");
  };

  const selectedScenarioEntries = useMemo(() => {
    const entries = [];
    for (const group of enrichedGroups) {
      const parentSelected = Boolean(
        group.filePath && selectedFiles.has(group.filePath),
      );
      for (const sc of group.annotatedScenarios || []) {
        const selected =
          parentSelected || selectedScenarioKeys.has(scenarioSelectionKey(sc, group));
        if (!selected) continue;
        entries.push({
          scenario: { ...sc, filePath: sc.testFile || group.filePath },
          group,
        });
      }
    }
    return entries;
  }, [enrichedGroups, selectedFiles, selectedScenarioKeys]);

  const selectedDraftScenarioEntries = useMemo(
    () => selectedScenarioEntries.filter((e) => isAiOrTempSystemScenario(e.scenario)),
    [selectedScenarioEntries],
  );

  const selectedProjectScenarioEntries = useMemo(
    () => selectedScenarioEntries.filter((e) => !isAiOrTempSystemScenario(e.scenario)),
    [selectedScenarioEntries],
  );

  // Two-step deletion: delete AI drafts first; once only project tests remain, hide them in draft view.
  const selectedDeletableScenarioEntries =
    selectedDraftScenarioEntries.length > 0
      ? selectedDraftScenarioEntries
      : selectedProjectScenarioEntries;
  const isProjectOnlyBulkDelete =
    selectedDraftScenarioEntries.length === 0 &&
    selectedProjectScenarioEntries.length > 0;

  const selectedDraftCount = useMemo(() => {
    const scenarioCount = selectedScenarioObjects.filter(
      (scenario) => resolveSystemOrigin(scenario) === "AI",
    ).length;
    if (scenarioCount > 0) return scenarioCount;
    return selectedGroupObjects.length > 0 && Number(pendingDraftCount) > 0
      ? Number(pendingDraftCount)
      : 0;
  }, [pendingDraftCount, selectedGroupObjects, selectedScenarioObjects]);

  const selectedTestCount =
    selectedScenarioObjects.length || selectedRunnableGroups.length;

  const suiteInventory = useMemo(() => {
    const seen = new Set();
    let projectCount = 0;
    let aiCount = 0;
    for (const group of enrichedGroups) {
      for (const sc of group.annotatedScenarios || []) {
        const key = `${String(sc.testFile || group.filePath || "").toLowerCase()}::${String(sc.title || sc.testName || sc.id || "").trim().toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (sc.origin === "AI") aiCount += 1;
        else projectCount += 1;
      }
    }
    return { total: projectCount + aiCount, projectCount, aiCount };
  }, [enrichedGroups]);

  const hasSelection = selectedGroupObjects.length > 0 || selectedScenarioObjects.length > 0;
  const stagedActions = pendingOpsCount > 0 && onApplyPendingChanges && (
    <button
      type="button"
      onClick={onApplyPendingChanges}
      disabled={isApplyingPending}
      title="Write temporary UI edits and additions to spec files"
      className={TEST_UI.btnWhite}
    >
      {isApplyingPending ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
      <span className="tabular-nums">{isApplyingPending ? "Applying..." : `Apply Changes (${pendingOpsCount})`}</span>
    </button>
  );

  // Zero-scan empty state matching Unit & Integration matrices
  if (!loading && specGroups.length === 0 && !e2eDiscovery?.counts) {
    return (
      <div className="bg-[var(--color-surface)] border border-[var(--color-border)] rounded-lg overflow-hidden">
        <div className="px-5 py-3 border-b border-[var(--color-border)] bg-[var(--color-surface-secondary)] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Layers className="w-4 h-4 text-[var(--color-primary)]" />
            <h3 className="text-xs font-semibold text-[var(--color-text)] m-0">
              Screens & Tests Matrix
            </h3>
          </div>
          <span className="px-2 py-0.5 rounded bg-[var(--color-bg)] border border-[var(--color-border)] text-[11px] font-mono text-[var(--color-text-muted)]">
            Awaiting scan
          </span>
        </div>

        <div className="py-12 px-6 max-w-2xl mx-auto">
          <div className="text-center mb-7">
            <h4 className="text-sm font-semibold text-[var(--color-text)] tracking-tight mb-1.5">
              Discovering E2E screens and specs in the background
            </h4>
            <p className="text-xs text-[var(--color-text-secondary)] max-w-md mx-auto leading-relaxed">
              Scan your frontend routes, components, and Playwright/Cypress spec files to map user and AI scenarios into one System Test matrix.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-6">
            <div className="p-3.5 rounded-md bg-[var(--color-bg)] border border-[var(--color-border)]">
              <div className="flex items-center gap-2 text-xs font-semibold text-[var(--color-text)] mb-1">
                <Radar className="w-3.5 h-3.5 text-[var(--color-primary)]" />
                <span>1. Discover screens and specs</span>
              </div>
              <p className="text-[11px] text-[var(--color-text-muted)] leading-relaxed m-0">
                Finds screens, UI components, API endpoints, and existing user or AI spec files without executing tests.
              </p>
            </div>
            <div className="p-3.5 rounded-md bg-[var(--color-bg)] border border-[var(--color-border)]">
              <div className="flex items-center gap-2 text-xs font-semibold text-[var(--color-text)] mb-1">
                <Terminal className="w-3.5 h-3.5 text-[var(--color-text-muted)]" />
                <span>2. Run Tests or Watch</span>
              </div>
              <p className="text-[11px] text-[var(--color-text-muted)] leading-relaxed m-0">
                Execute all user &amp; AI System Test scenarios for coverage, or toggle Watch Mode to stream live browser actions.
              </p>
            </div>
          </div>

          {onSyncCatalog && (
            <div className="flex justify-center">
              <button
                type="button"
                onClick={onSyncCatalog}
                disabled={syncingCatalog}
                className={TEST_UI.btnWhite}
              >
                {syncingCatalog ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>Scanning E2E Screens...</span>
                  </>
                ) : (
                  <>
                    <ScanSearch className="w-3.5 h-3.5" />
                    <span>Scan E2E</span>
                  </>
                )}
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {!loading && specGroups.length > 0 && suiteInventory.total === 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-3">
          <div className="min-w-0 space-y-0.5">
            <p className="m-0 text-xs font-semibold text-[var(--color-text)]">
              No System Tests detected in this project yet ·{" "}
              <span className="font-mono tabular-nums">{specGroups.length}</span>{" "}
              {specGroups.length === 1 ? "screen" : "screens"} discovered
            </p>
            <p className="m-0 text-xs text-[var(--color-text-secondary)]">
              Generate verified Playwright or Cypress System Tests with CovAI to cover your discovered routes, UI interactions, and API endpoints.
            </p>
          </div>
          {onGenerateAll && (
            <button
              type="button"
              onClick={onGenerateAll}
              disabled={!canUseAi}
              className={TEST_UI.btnPrimary}
            >
              <Plus size={12} />
              <span>Generate System Tests</span>
            </button>
          )}
        </div>
      )}
      {/* ── Filter & Batch Toolbar (mirrors Unit & Integration) ── */}
      <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[260px]">
            <div className="relative flex-1 min-w-[220px] max-w-md">
              <Search
                size={13}
                className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)]"
              />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                aria-label="Search screens, specs, or scenarios"
                placeholder="Filter by screen, route, spec file, or scenario..."
                className="w-full pl-8 pr-3 py-1.5 rounded-md bg-[var(--color-bg)] border border-[var(--color-border)] text-xs text-[var(--color-text)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-primary)]"
              />
            </div>

            <div
              className="inline-flex items-center rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] p-0.5 text-[11px]"
              role="group"
              aria-label="Filter specs by status"
            >
              {[
                { id: "ALL", label: "All" },
                { id: "PASS", label: "Pass" },
                { id: "PARTIAL", label: "Partial" },
                { id: "FAIL", label: "Fail" },
                { id: "UNCOVERED", label: "Uncovered" },
              ].map((pill) => (
                <button
                  key={pill.id}
                  type="button"
                  onClick={() => setStatusFilter(pill.id)}
                  aria-pressed={statusFilter === pill.id}
                  className={`px-2 py-1 rounded text-[11px] font-medium transition-colors cursor-pointer ${
                    statusFilter === pill.id
                      ? "bg-[var(--color-surface)] text-[var(--color-text)] shadow-xs"
                      : "text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
                  }`}
                >
                  {pill.label}
                </button>
              ))}
            </div>
          </div>

        </div>

        <div className={TEST_UI.actionRow}>
          <div className={TEST_UI.actionSummary}>
            {hasSelection ? (
              <span>
                {selectedGroupObjects.length > 0
                  ? `${selectedGroupObjects.length} ${selectedGroupObjects.length === 1 ? "screen" : "screens"} selected`
                  : `${selectedScenarioObjects.length} ${selectedScenarioObjects.length === 1 ? "scenario" : "scenarios"} selected`}
              </span>
            ) : (
              <span className="inline-flex flex-wrap items-center gap-1.5 font-mono tabular-nums">
                <span>{specGroups.length} screen(s)</span>
                {suiteInventory.total > 0 && (
                  <span className="text-[var(--color-text-muted)]">
                    · {suiteInventory.projectCount > 0 ? `${suiteInventory.projectCount} existing` : ""}
                    {suiteInventory.projectCount > 0 && suiteInventory.aiCount > 0 ? " + " : ""}
                    {suiteInventory.aiCount > 0 ? `${suiteInventory.aiCount} CovAI` : ""} test(s)
                  </span>
                )}
              </span>
            )}
          </div>

          <div className={TEST_UI.actionGroup}>
            {onSyncCatalog && (
              <button
                type="button"
                onClick={onSyncCatalog}
                disabled={syncingCatalog || Boolean(runningTarget) || applyingDraft}
                title="Rescan frontend screens and E2E spec files from repository"
                className={TEST_UI.btnWhite}
              >
                <RefreshCw
                  size={12}
                  className={syncingCatalog ? "animate-spin" : ""}
                />
                <span>{syncingCatalog ? "Scanning..." : "Rescan E2E"}</span>
              </button>
            )}
            {selectedGroupObjects.length === 0 && onGenerateAll ? (
              <button
                type="button"
                onClick={onGenerateAll}
                disabled={!canUseAi}
                title="Generate AI System Test drafts for discovered screens"
                className={TEST_UI.btnWhite}
              >
                <Plus size={12} />
                <span>Generate All</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => onGenerateSelected?.(selectedGroupObjects)}
                disabled={!canUseAi || selectedGroupObjects.length === 0 || !onGenerateSelected}
                title="Generate System Test drafts for the selected screens"
                className={TEST_UI.btnWhite}
              >
                <Plus size={12} />
                <span className="tabular-nums">
                  Generate Selected ({selectedGroupObjects.length})
                </span>
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                if (selectedScenarioObjects.length > 0 && onRunSelectedScenarios) {
                  onRunSelectedScenarios(selectedScenarioObjects);
                } else if (selectedRunnableGroups.length > 0 && onRunSelectedFiles) {
                  onRunSelectedFiles(selectedRunnableGroups);
                }
              }}
              disabled={
                !canRunTests ||
                selectedTestCount === 0 ||
                (selectedScenarioObjects.length > 0
                  ? !onRunSelectedScenarios
                  : !onRunSelectedFiles)
              }
              title="Run selected System Tests"
              className={TEST_UI.btnWhite}
            >
              <Play size={11} fill="currentColor" />
              <span className="tabular-nums">
                Run Selected Tests ({selectedTestCount})
              </span>
            </button>
            <button
              type="button"
              onClick={onApplyDraft}
              disabled={
                selectedDraftCount === 0 ||
                !canApplyDraft ||
                applyingDraft ||
                !onApplyDraft
              }
              title={
                canApplyDraft
                  ? "Apply the verified System Test draft to the workspace"
                  : "Run the selected generated tests successfully before applying the draft"
              }
              className={TEST_UI.btnWhite}
            >
              {applyingDraft ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <Check size={12} />
              )}
              <span className="tabular-nums">
                {applyingDraft
                  ? "Applying..."
                  : `Apply Selected Drafts (${selectedDraftCount})`}
              </span>
            </button>
            {stagedActions}
            <button
              type="button"
              onClick={() =>
                onDeleteSelectedScenarios?.(selectedDeletableScenarioEntries, {
                  isProjectOnly: isProjectOnlyBulkDelete,
                  protectedCount:
                    selectedDraftScenarioEntries.length > 0
                      ? selectedProjectScenarioEntries.length
                      : 0,
                })
              }
              disabled={
                !canEditTests ||
                selectedDeletableScenarioEntries.length === 0 ||
                Boolean(runningTarget) ||
                applyingDraft ||
                Boolean(deletingTarget) ||
                !onDeleteSelectedScenarios
              }
              className={TEST_UI.btnWhite}
              title={
                isProjectOnlyBulkDelete
                  ? `Remove ${selectedDeletableScenarioEntries.length} project test(s) from draft view (source files untouched)`
                  : `Delete ${selectedDeletableScenarioEntries.length} AI-generated system test scenario(s)`
              }
            >
              <Trash2 size={12} />
              <span className="tabular-nums">
                Delete ({selectedDeletableScenarioEntries.length})
              </span>
            </button>
            <button
              type="button"
              onClick={toggleExpandAll}
              title={allExpanded ? "Collapse all screens" : "Expand all screens"}
              className={TEST_UI.btnWhite}
            >
              <ChevronsUpDown size={12} />
              <span>{allExpanded ? "Collapse all" : "Expand all"}</span>
            </button>
          </div>
        </div>
      </div>

      {/* ── Screens & Scenarios Data Table ── */}
      <div className="bg-[var(--color-surface)] border border-[var(--color-border)] rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse min-w-[760px]" aria-busy={loading}>
            <thead>
              <tr className="border-b border-[var(--color-border)] bg-[var(--color-bg)]/60 text-[11px] font-medium text-[var(--color-text-muted)]">
                <th className="py-2.5 pl-4 pr-2 w-8">
                  <input
                    type="checkbox"
                    checked={allVisibleSelected}
                    disabled={selectableGroups.length === 0}
                    onChange={toggleSelectAllFiles}
                    className="size-3.5 cursor-pointer rounded accent-[var(--color-text)]"
                    aria-label="Select all visible screens"
                  />
                </th>
                <th className="py-2.5 px-3">Screen / Route</th>
                <th className="py-2.5 px-3 w-56">Components &amp; Source</th>
                <th className="py-2.5 px-3 w-32">Status</th>
                <th className="py-2.5 px-3 w-24 text-right">Scenarios</th>
                <th className="py-2.5 pl-3 pr-4 w-36 text-right">Actions</th>
              </tr>
            </thead>

            <tbody className="divide-y divide-[var(--color-border)] text-xs">
              {loading && specGroups.length === 0 ? (
                Array.from({ length: 4 }, (_, idx) => (
                  <tr key={idx}>
                    <td className="py-3 pl-4 pr-2"><Skeleton className="size-4" /></td>
                    <td className="py-3 px-3"><Skeleton className="h-4 w-52" /></td>
                    <td className="py-3 px-3"><Skeleton className="h-4 w-36" /></td>
                    <td className="py-3 px-3"><Skeleton className="h-4 w-20" /></td>
                    <td className="py-3 px-3 text-right"><Skeleton className="ml-auto h-4 w-12" /></td>
                    <td className="py-3 pl-3 pr-4 text-right"><Skeleton className="ml-auto h-6 w-20" /></td>
                  </tr>
                ))
              ) : filteredGroups.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-xs text-[var(--color-text-muted)]">
                    {specGroups.length === 0
                      ? "No screens or specs found in this snapshot."
                      : "No screens match your search or status filter."}
                  </td>
                </tr>
              ) : (
                filteredGroups.map((group) => {
                  const isExpanded = expandedKeys.has(group.key);
                  const isFileSelected = Boolean(group.filePath && selectedFiles.has(group.filePath));
                  const isRunningGroup = runningTarget === group.filePath;
                  const featureName = group.featureName?.trim();
                  const compList = Array.isArray(group.components) ? group.components : [];
                  const apiList = Array.isArray(group.apis) ? group.apis : [];
                  const modelList = Array.isArray(group.models) ? group.models : [];
                  const subtitleParts = [];
                  if (compList.length > 0) {
                    subtitleParts.push(
                      `${compList.length} component${compList.length > 1 ? "s" : ""} (${compList.slice(0, 2).map((c) => c.name).join(", ")}${compList.length > 2 ? ", …" : ""})`,
                    );
                  }
                  if (apiList.length > 0) {
                    subtitleParts.push(
                      apiList.slice(0, 2).map((a) => `${a.method} ${a.path}`).join(", ") + (apiList.length > 2 ? ", …" : ""),
                    );
                  }
                  if (modelList.length > 0) {
                    subtitleParts.push(`models: ${modelList.slice(0, 3).join(", ")}`);
                  }
                  const subtitle =
                    subtitleParts.join(" · ") ||
                    (featureName && featureName !== "E2E Spec Flow" ? featureName : "");
                  const scenarioCount = group.annotatedScenarios.length;
                  const hasRunnable = scenarioCount > 0;
                  const sourceToOpen = group.screenFile || (!group.isScreenRow ? group.filePath : null);
                  const passedCount = group.caseCov?.passedCount || 0;
                  const failedCount = group.caseCov?.failedCount || 0;
                  const notRunCount = group.caseCov?.notRunCount || 0;

                  return (
                    <React.Fragment key={group.key}>
                      <tr
                        onClick={() => toggleExpand(group.key)}
                        className={`group transition-colors cursor-pointer ${
                          isExpanded
                            ? "bg-[var(--color-surface-secondary)]/50"
                            : isFileSelected
                              ? "bg-[var(--color-surface-secondary)]/45"
                              : "hover:bg-[var(--color-surface-secondary)]/30"
                        }`}
                      >
                        <td className="py-3.5 pl-4 pr-2 align-top" onClick={(e) => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            checked={isFileSelected}
                            onChange={() => group.filePath && toggleSelectFile(group.filePath)}
                            className="mt-0.5 rounded border-[var(--color-border)] bg-[var(--color-bg)] accent-[var(--color-text)] cursor-pointer"
                            aria-label={`Select ${group.displayName || group.filePath}`}
                          />
                        </td>

                        <td className="py-3.5 px-3 align-top">
                          <div className="flex items-start gap-2 min-w-0">
                            <span className="mt-0.5 shrink-0 text-[var(--color-text-muted)]" aria-hidden="true">
                              {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                            </span>
                            <div className="min-w-0">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="inline-flex shrink-0 items-center rounded border border-[var(--color-border)] bg-[var(--color-surface-secondary)] px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase text-[var(--color-text-secondary)]">
                                  {group.isScreenRow ? "SCREEN" : "SPEC"}
                                </span>
                                <span className="truncate font-mono text-xs font-medium text-[var(--color-text)]" title={group.screenFile || group.filePath}>
                                  {group.screenName || group.displayName || group.filePath}
                                </span>
                                {group.isScreenRow && group.targetRoute && (
                                  <span className="truncate font-mono text-[11px] text-[var(--color-text-muted)]">
                                    {group.targetRoute}
                                  </span>
                                )}
                              </div>
                              {subtitle && (
                                <div className="mt-1 truncate text-[11px] text-[var(--color-text-muted)] max-w-xl" title={subtitle}>
                                  {subtitle}
                                </div>
                              )}
                            </div>
                          </div>
                        </td>

                        <td className="py-3 px-3 align-top">
                          <div className="truncate font-mono text-[11px] text-[var(--color-text-secondary)] max-w-[13rem]">
                            {compList.length > 0
                              ? compList.map((c) => c.name).join(", ")
                              : modelList.length > 0
                                ? modelList.join(", ")
                                : "—"}
                          </div>
                          {sourceToOpen && (
                            <button
                              type="button"
                              onClick={(e) => {
                                if (onOpenSpecFile) {
                                  e.stopPropagation();
                                  onOpenSpecFile(sourceToOpen);
                                }
                              }}
                              className="mt-0.5 inline-flex max-w-[13rem] items-center gap-1 truncate font-mono text-[10px] text-[var(--color-text-muted)] hover:text-[var(--color-primary)] hover:underline cursor-pointer"
                              title={sourceToOpen}
                            >
                              <Code2 size={10} className="shrink-0 opacity-70" />
                              <span className="truncate">{sourceToOpen}</span>
                            </button>
                          )}
                        </td>

                        <td className="py-3.5 px-3 align-top">
                          <div className="pt-0.5">
                            {group.groupStatus === "PASS" ? (
                              <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--color-text-secondary)]">
                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500/65" />
                                Covered
                              </span>
                            ) : group.groupStatus === "PARTIAL" ? (
                              <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--color-text-muted)] font-mono tabular-nums">
                                <span className="w-1.5 h-1.5 rounded-full bg-[var(--color-text-muted)]/70" />
                                Partial ({group.caseCov?.passedCasesCount || 0}/{group.caseCov?.totalRequired || 0})
                              </span>
                            ) : group.groupStatus === "FAIL" ? (
                              <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-rose-300/85">
                                <span className="w-1.5 h-1.5 rounded-full bg-rose-400/75" />
                                Failed
                              </span>
                            ) : group.groupStatus === "FLAKY" ? (
                              <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--color-text-secondary)]">
                                <span className="w-1.5 h-1.5 rounded-full bg-[var(--color-text-muted)]/70" />
                                Flaky
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1.5 text-[11px] text-[var(--color-text-muted)]">
                                <span className="w-1.5 h-1.5 rounded-full bg-[var(--color-border-strong)]" />
                                Uncovered
                              </span>
                            )}
                          </div>
                        </td>

                        <td className="py-3.5 px-3 text-right font-mono tabular-nums text-[11px] align-top">
                          <div className="pt-0.5">
                            {scenarioCount === 0 ? (
                              <span className="text-[var(--color-text-muted)]">—</span>
                            ) : (
                              <span className="text-[var(--color-text-secondary)]">
                                {scenarioCount} {scenarioCount === 1 ? "test" : "tests"}
                              </span>
                            )}
                          </div>
                        </td>

                        <td className="py-3.5 pl-3 pr-4 text-right align-top" onClick={(e) => e.stopPropagation()}>
                          <div className="inline-flex items-center justify-end gap-1 opacity-80 group-hover:opacity-100 transition-opacity">
                            {onOpenAddTest && (
                              <button
                                type="button"
                                onClick={() => onOpenAddTest(group)}
                                disabled={!canEditTests || Boolean(runningTarget)}
                                title={
                                  canEditTests
                                    ? "Add a test scenario for this screen"
                                    : "You do not have permission to add scenarios"
                                }
                                className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium text-[var(--color-text-secondary)] hover:text-[var(--color-text)] hover:bg-[var(--color-surface-secondary)] transition-colors cursor-pointer disabled:opacity-45 disabled:pointer-events-none"
                              >
                                <Plus className="w-3 h-3" />
                                <span>Add</span>
                              </button>
                            )}
                            {hasRunnable && onRunSpecFile ? (
                              <button
                                type="button"
                                onClick={() => onRunSpecFile(group)}
                                disabled={!canRunTests || isRunningGroup}
                                title={
                                  canRunTests
                                    ? "Run this screen's System Tests"
                                    : "You do not have permission to run tests"
                                }
                                className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium text-[var(--color-text-secondary)] hover:text-[var(--color-text)] hover:bg-[var(--color-surface-secondary)] transition-colors cursor-pointer disabled:opacity-45 disabled:pointer-events-none"
                              >
                                {isRunningGroup ? <Loader2 size={11} className="animate-spin" /> : <Play className="w-3 h-3" />}
                                <span>Run</span>
                              </button>
                            ) : null}
                          </div>
                        </td>
                      </tr>

                      {/* ── Expanded Screen Drawer (mirrors Unit & Integration) ── */}
                      {isExpanded && (
                        <tr className="bg-[var(--color-bg)]">
                          <td colSpan={6} className="p-0">
                            <div className="px-6 py-4 border-l-2 border-[var(--color-border-strong)] space-y-3.5">
                              {/* Case Coverage & Execution Readiness Strip */}
                              <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] text-[11px] font-mono">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-[var(--color-text-muted)]">
                                    Cases ({group.caseCov.coveredCount}/{group.caseCov.totalRequired}):
                                  </span>
                                  {(group.caseCov.cases || []).map((c) => (
                                    <span
                                      key={c.key}
                                      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border ${
                                        c.covered
                                          ? "bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)] border-[var(--color-border)]"
                                          : "bg-transparent text-[var(--color-text-muted)] border-[var(--color-border)] border-dashed"
                                      }`}
                                    >
                                      <span className={c.covered ? "text-emerald-500/75" : "text-[var(--color-text-muted)]"}>
                                        {c.covered ? "✓" : "○"}
                                      </span>
                                      <span>{c.label}</span>
                                    </span>
                                  ))}
                                </div>

                                <div className="flex flex-wrap items-center gap-2 tabular-nums">
                                  {scenarioCount === 0 ? (
                                    <span className="text-[var(--color-text-muted)]">No scenarios</span>
                                  ) : passedCount + failedCount === 0 ? (
                                    <span className="text-[var(--color-text-muted)]">
                                      {scenarioCount} ready · not run yet
                                    </span>
                                  ) : (
                                    <span>
                                      <span className="text-[var(--color-text-secondary)]">{passedCount} passed</span>
                                      {failedCount > 0 && (
                                        <span className="text-rose-300/85"> · {failedCount} failed</span>
                                      )}
                                      {notRunCount > 0 && (
                                        <span className="text-[var(--color-text-muted)]"> · {notRunCount} pending</span>
                                      )}
                                    </span>
                                  )}
                                  {group.caseCov.redundantCount > 0 && (
                                    <span className="px-1.5 py-0.5 rounded border border-[var(--color-border)] bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)] text-[10px]">
                                      {group.caseCov.redundantCount} duplicate
                                    </span>
                                  )}
                                </div>
                              </div>

                              {group.annotatedScenarios.length === 0 ? (
                                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-dashed border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-4 text-xs text-[var(--color-text-muted)]">
                                  <span>No test scenarios mapped to this screen yet.</span>
                                  <div className="flex items-center gap-3">
                                    {onOpenAddTest && (
                                      <button
                                        type="button"
                                        onClick={() => onOpenAddTest(group)}
                                        disabled={!canEditTests || Boolean(runningTarget)}
                                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium bg-[var(--color-bg)] hover:bg-[var(--color-surface-secondary)] text-[var(--color-text)] border border-[var(--color-border)] transition-colors cursor-pointer disabled:opacity-45 disabled:pointer-events-none"
                                      >
                                        <Plus className="w-3.5 h-3.5" />
                                        <span>Add Custom Scenario</span>
                                      </button>
                                    )}
                                  </div>
                                </div>
                              ) : (
                                <div className="rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] divide-y divide-[var(--color-border)]/70">
                                  {group.annotatedScenarios.map((sc, idx) => {
                                    const st = normalizeStatus(sc.status);
                                    const selKey = scenarioSelectionKey(sc, group);
                                    const isChecked = Boolean(isFileSelected) || selectedScenarioKeys.has(selKey);
                                    const isFixingThis = fixingTarget === selKey || fixingTarget === sc.id;
                                    const isDeletingThis = deletingTarget === selKey || deletingTarget === sc.id;
                                    const failed = st === "FAIL" || st === "FLAKY";
                                    const cleanFailSummary = failed
                                      ? sc.failureSummary || summarizeSystemFailure(sc.failureMessages || "")
                                      : "";
                                    const rawTechnicalLog = Array.isArray(sc.failureMessages)
                                      ? sc.failureMessages.join("\n\n")
                                      : String(sc.failureMessages || "");
                                    const tag = caseTag(sc);
                                    const duration = formatDuration(sc.durationMs);
                                    const title = sc.title || sc.testName;
                                    const isAiOrigin = sc.origin === "AI";

                                    return (
                                      <div
                                        key={`${selKey}-${idx}`}
                                        className="px-3.5 py-2.5 space-y-1.5"
                                      >
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                          <div className="flex items-center gap-2.5 min-w-0 flex-1">
                                            <input
                                              type="checkbox"
                                              checked={isChecked}
                                              disabled={Boolean(sc.isBlueprintOnly)}
                                              onChange={() => toggleSelectScenario(sc, group)}
                                              className="rounded border-[var(--color-border)] bg-[var(--color-bg)] accent-[var(--color-text)] cursor-pointer shrink-0"
                                              aria-label={`Select scenario ${title}`}
                                            />
                                            {(st === "PASS" || st === "FAIL" || st === "FLAKY") && (
                                              <span className="shrink-0" aria-label={st.toLowerCase()}>
                                                {st === "PASS" ? (
                                                  <CheckCircle2 className="w-3.5 h-3.5 text-[var(--color-text-secondary)] shrink-0" />
                                                ) : st === "FAIL" ? (
                                                  <XCircle className="w-3.5 h-3.5 text-[var(--color-text)] shrink-0" />
                                                ) : (
                                                  <AlertTriangle className="w-3.5 h-3.5 text-[var(--color-text-secondary)] shrink-0" />
                                                )}
                                              </span>
                                            )}

                                            <div className="min-w-0 flex-1">
                                              <div className="text-xs font-medium text-[var(--color-text)] break-words" title={title}>
                                                {title}
                                              </div>
                                              <div className="flex flex-wrap items-center gap-1.5 mt-1 text-[10px] font-mono">
                                                {tag && (
                                                  <span className="px-1.5 py-0.2 rounded border border-[var(--color-border)] bg-[var(--color-bg)] text-[var(--color-text-secondary)] font-medium">
                                                    {tag}
                                                  </span>
                                                )}
                                                <span
                                                  className={`px-1.5 py-0.2 rounded border font-medium ${
                                                    st === "PASS"
                                                      ? "bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)] border-[var(--color-border)]"
                                                      : st === "FAIL"
                                                        ? "bg-rose-500/[0.06] text-rose-300/85 border-rose-500/20"
                                                        : st === "FLAKY"
                                                          ? "bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)] border-[var(--color-border)]"
                                                          : "bg-[var(--color-bg)] text-[var(--color-text-muted)] border-[var(--color-border)]"
                                                  }`}
                                                >
                                                  {st === "PASS"
                                                    ? "Executed · Pass"
                                                    : st === "FAIL"
                                                      ? "Executed · Fail"
                                                      : st === "FLAKY"
                                                        ? "Executed · Flaky"
                                                        : "Not run"}
                                                </span>
                                                {/* Exactly 2 origin statuses: PROJECT_EXISTING vs AI (no Draft) */}
                                                <span
                                                  title={isAiOrigin ? "Generated by CovAI" : "Existing / user-uploaded project test"}
                                                  className="px-1.5 py-0.2 rounded bg-[var(--color-bg)] border border-[var(--color-border)] text-[var(--color-text-muted)]"
                                                >
                                                  {isAiOrigin ? "AI" : "PROJECT_EXISTING"}
                                                </span>
                                                {sc.testFile && sc.testFile !== "unknown" && (
                                                  <button
                                                    type="button"
                                                    onClick={() => onOpenSpecFile?.(sc.testFile, sc)}
                                                    className="text-[var(--color-text-muted)] hover:text-[var(--color-primary)] hover:underline truncate max-w-[240px] cursor-pointer"
                                                    title={sc.testFile}
                                                  >
                                                    {sc.testFile}
                                                  </button>
                                                )}
                                                {duration && (
                                                  <span className="text-[var(--color-text-muted)] tabular-nums">
                                                    {duration}
                                                  </span>
                                                )}
                                              </div>
                                            </div>
                                          </div>

                                          {/* Quiet Ghost Scenario Actions (matches Integration Test) */}
                                          <div className="flex items-center gap-1 shrink-0">
                                            {failed && canUseAi && onAIFixScenario && (
                                              <button
                                                type="button"
                                                onClick={() => onAIFixScenario(sc, group)}
                                                disabled={isFixingThis}
                                                title="Ask AI to diagnose and repair this failing scenario"
                                                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-[var(--color-border)] bg-[var(--color-surface-secondary)] hover:bg-[var(--color-surface-muted)] text-[var(--color-text-secondary)] hover:text-[var(--color-text)] text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-50"
                                              >
                                                {isFixingThis ? <Loader2 className="w-2.5 h-2.5 animate-spin" /> : <Wrench className="w-2.5 h-2.5" />}
                                                <span>AI Fix</span>
                                              </button>
                                            )}

                                            {canEditTests && onOpenEditScenario && (
                                              <button
                                                type="button"
                                                onClick={() => onOpenEditScenario(sc, group)}
                                                title="Edit scenario code"
                                                className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium text-[var(--color-text-secondary)] hover:text-[var(--color-text)] hover:bg-[var(--color-surface-secondary)] transition-colors cursor-pointer"
                                              >
                                                <Edit3 className="w-2.5 h-2.5 text-[var(--color-primary)]" />
                                                <span>Edit</span>
                                              </button>
                                            )}

                                            {onOpenSpecFile && (
                                              <button
                                                type="button"
                                                onClick={() => onOpenSpecFile(sc.testFile || group.filePath, sc)}
                                                title="Open spec code"
                                                className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium text-[var(--color-text-secondary)] hover:text-[var(--color-text)] hover:bg-[var(--color-surface-secondary)] transition-colors cursor-pointer"
                                              >
                                                <Code2 className="w-2.5 h-2.5" />
                                                <span>Code</span>
                                              </button>
                                            )}

                                            {canEditTests && onDeleteScenario && (
                                              <button
                                                type="button"
                                                onClick={() => onDeleteScenario(sc, group)}
                                                disabled={isDeletingThis}
                                                title="Delete this scenario"
                                                className="p-1 rounded text-[var(--color-text-muted)] hover:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer disabled:opacity-45"
                                              >
                                                {isDeletingThis ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
                                              </button>
                                            )}
                                          </div>
                                        </div>

                                        {failed && cleanFailSummary && (
                                          <div className="ml-7 mt-2 space-y-1.5 rounded-md border border-rose-500/20 bg-rose-500/[0.04] px-3 py-2 text-xs">
                                            <p className="leading-snug text-rose-300/95">{cleanFailSummary}</p>
                                            {rawTechnicalLog && (
                                              <details className="text-[11px] text-[var(--color-text-muted)]">
                                                <summary className="cursor-pointer select-none hover:text-[var(--color-text-secondary)]">
                                                  Technical details
                                                </summary>
                                                <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--color-border)] bg-[var(--color-bg)] p-2 font-mono text-[11px] text-[var(--color-text-secondary)]">
                                                  {rawTechnicalLog}
                                                </pre>
                                              </details>
                                            )}
                                          </div>
                                        )}
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
});

export default SystemSpecMatrixTable;

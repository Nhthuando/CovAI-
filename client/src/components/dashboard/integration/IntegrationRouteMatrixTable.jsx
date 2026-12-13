import React, {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  loadMatrixSelection,
  saveMatrixSelection,
  toggleParentSelection,
  toggleAllParentsSelection,
  toggleChildSelection,
} from "../../../lib/matrixSelectionStorage.js";
import {
  Search,
  CheckCircle2,
  XCircle,
  Play,
  ChevronDown,
  ChevronRight,
  FileCode,
  Layers,
  RefreshCw,
  Network,
  Plus,
  Edit3,
  Trash2,
  Radar,
  Code2,
  AlertTriangle,
  ShieldCheck,
  Terminal,
  Copy,
  Check,
  ChevronsUpDown,
  Power,
  Eye,
  Wrench,
  HardDriveDownload,
  Loader2,
} from "lucide-react";
import ConfirmDialog from "../../common/ConfirmDialog.jsx";
import {
  CATEGORY_LABELS,
  classifyScenario,
  findMatchingIntegrationEndpoint,
  getEndpointCaseCoverage,
  getEpIdentityKey,
  getScenarioIdentityKey,
  summarizeIntegrationFailure,
} from "./integrationCaseCoverage.js";
import { TEST_UI } from "../shared/testingUiTokens.js";

const UNMAPPED_PARENT_KEY = "__UNMAPPED_SUITE_SCENARIOS__";

export const METHOD_STYLES = {
  GET: "bg-[var(--color-bg)] text-[var(--color-text-secondary)] border-[var(--color-border)]",
  POST: "bg-[var(--color-surface-secondary)] text-[var(--color-text)] border-[var(--color-border-strong)]",
  PUT: "bg-[var(--color-surface-secondary)] text-[var(--color-text)] border-[var(--color-border)]",
  PATCH:
    "bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)] border-[var(--color-border)]",
  DELETE:
    "bg-[var(--color-surface-secondary)] text-[var(--color-text)] border-[var(--color-border)]",
  DEFAULT:
    "bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)] border-[var(--color-border)]",
};

function isBoilerplateDescription(description) {
  if (!description || typeof description !== "string") return true;
  return /^(Fetches|Creates or processes|Updates|Deletes|Handles|Processes)\s+requests?\s+at\s+/i.test(
    description.trim(),
  );
}

const HTTP_METHODS = ["ALL", "GET", "POST", "PUT", "PATCH", "DELETE"];

function normalizePathForMatch(p = "") {
  const clean = String(p || "")
    .split("?")[0]
    .trim()
    .replace(/\/+$/, "");
  return clean || "/";
}

function doesRouteMatch(routePath = "", requestPath = "") {
  const normRoute = normalizePathForMatch(routePath);
  const normReq = normalizePathForMatch(requestPath);
  if (normRoute.toLowerCase() === normReq.toLowerCase()) return true;

  const routeParts = normRoute.split("/").filter(Boolean);
  const reqParts = normReq.split("/").filter(Boolean);
  if (routeParts.length !== reqParts.length) return false;

  for (let i = 0; i < routeParts.length; i++) {
    const rp = routeParts[i];
    const qp = reqParts[i];
    if (
      rp.startsWith(":") ||
      (rp.startsWith("{") && rp.endsWith("}")) ||
      (rp.startsWith("[") && rp.endsWith("]")) ||
      rp === "*"
    ) {
      continue;
    }
    if (rp.toLowerCase() !== qp.toLowerCase()) return false;
  }
  return true;
}

// Deletion is intentionally limited to AI-owned drafts. Project tests and
// user-edited scenarios can appear in the same matrix row as generated tests,
// so an aiTestId by itself is not sufficient permission to delete a scenario.
function isAiGeneratedScenario(sc) {
  if (!sc || sc.stagedTemp) return false;
  const origin = String(sc.origin || "").toUpperCase();
  if (
    sc.userEdited ||
    sc.isManuallyAdded ||
    [
      "PROJECT_EXISTING",
      "USER_ADDED",
      "USER_MODIFIED",
      "STAGED_ADD",
      "MANUAL",
      "EXISTING",
    ].includes(origin)
  ) {
    return false;
  }
  if (origin.startsWith("AI")) return true;
  return Boolean(
    sc.aiTestId && !String(sc.aiTestId).startsWith("existing_test_"),
  );
}

const IntegrationRouteMatrixTable = forwardRef(
  function IntegrationRouteMatrixTable(
    {
      snapshotId = null,
      endpoints = [],
      aiTests = [],
      hasScanned = false,
      hasAnalyzedCoverage = false,
      isScanning = false,
      onScanEndpoints,
      onGenerateTest,
      onGenerateSelected,
      onGenerateAllTests,
      onRunEndpoint,
      onRunSelected,
      onRunSelectedScenarios,
      onRunScenario,
      onOpenAddScenario,
      onOpenEditScenario,
      onDeleteScenario,
      onDeleteSelectedScenarios = null,
      isDeletingSelected = false,
      onToggleScenario,
      onAIFixScenario,
      onApplyScenario,
      onApplySelectedScenarios = null,
      onOpenSourceFile,
      onOpenArchitecture = null,
      onSimulateEndpoint = null,
      onSimulateScenario = null,
      isGenerating = false,
      isRunning = false,
      generatingKey = null,
      runningKey = null,
      pendingOpsCount = 0,
      isApplyingPending = false,
      onApplyPendingChanges = null,
      onDiscardPendingChanges = null,
    },
    ref,
  ) {
    const [searchQuery, setSearchQuery] = useState("");
    const [methodFilter, setMethodFilter] = useState("ALL");
    const [statusFilter, setStatusFilter] = useState("ALL");
    const [moduleFilter, setModuleFilter] = useState("ALL");
    const [expandedRows, setExpandedRows] = useState(new Set());
    const [expandedLogicKeys, setExpandedLogicKeys] = useState(new Set());
    const [selectedEndpointKeys, setSelectedEndpointKeys] = useState(
      () => loadMatrixSelection("integration", snapshotId).parents,
    );
    const [selectedScenarioKeys, setSelectedScenarioKeys] = useState(
      () => loadMatrixSelection("integration", snapshotId).children,
    );

    const [expandedScenarioCodeKey, setExpandedScenarioCodeKey] =
      useState(null);
    const [pendingDelete, setPendingDelete] = useState(null);
    const [copiedKey, setCopiedKey] = useState(null);

    useEffect(() => {
      saveMatrixSelection(
        "integration",
        snapshotId,
        selectedEndpointKeys,
        selectedScenarioKeys,
      );
    }, [snapshotId, selectedEndpointKeys, selectedScenarioKeys]);

    // Merge endpoint scenarios + aiTests requests so 100% of scenarios (AI, Repo, Custom) live inside the matrix
    const { enrichedEndpoints, unmappedScenarios, totalScenarioCount } =
      useMemo(() => {
        const allAiRequests = [];
        for (const testFile of aiTests || []) {
          if (String(testFile.id || "").startsWith("existing_test_")) continue;
          const requests = Array.isArray(testFile.requests)
            ? testFile.requests
            : [];
          for (const req of requests) {
            if (req.origin === "PROJECT_EXISTING") continue;
            const resolvedTitle = req.title || req.testName || req.name || "";
            allAiRequests.push({
              ...req,
              title: resolvedTitle,
              aiTestId: req.aiTestId || testFile.id,
              scenarioId: req.scenarioId || req.id,
              version: testFile.version ?? req.version ?? 1,
              filePath: req.filePath || testFile.filePath,
              fullFileCode: testFile.code || "",
              origin: req.origin || testFile.origin || "AI",
              enabled: req.enabled !== false,
              userEdited: Boolean(req.userEdited),
            });
          }
        }

        const usedAiRequestKeys = new Set();
        let scenarioCounter = 0;

        const mappedEndpoints = (endpoints || []).map((ep) => {
          const epMethod = (ep.method || "GET").toUpperCase();
          const epPath = ep.path || "/";
          const baseScenarios = Array.isArray(ep.scenarios) ? ep.scenarios : [];

          // Match AI/Repo test requests targeting this endpoint (prefer concrete routes over wildcards)
          const matchingAiReqs = allAiRequests.filter((req) => {
            const reqMethod = (req.method || "GET").toUpperCase();
            return (
              findMatchingIntegrationEndpoint(
                endpoints,
                reqMethod,
                req.path || "/",
              ) === ep
            );
          });

          const merged = [];
          const seenScenarioIds = new Set();
          const seenTitles = new Set();

          // 1. Merge base scenarios from endpoint with metadata from matchingAiReqs
          for (const sc of baseScenarios) {
            const scStatusUpper = String(sc.status || "").toUpperCase();
            const isExecuted =
              scStatusUpper === "PASSED" ||
              scStatusUpper === "PASS" ||
              scStatusUpper === "FAILED" ||
              scStatusUpper === "FAIL";
            const isRepoTest =
              !sc.aiTestId ||
              String(sc.aiTestId).startsWith("existing_test_") ||
              sc.origin === "PROJECT_EXISTING";
            if (!hasAnalyzedCoverage && isRepoTest && !isExecuted) {
              continue;
            }
            const scTitleNorm = String(sc.title || sc.name || "")
              .trim()
              .toLowerCase();
            const matchedReq = matchingAiReqs.find((r) => {
              if (
                sc.scenarioId &&
                r.scenarioId &&
                sc.scenarioId === r.scenarioId
              ) {
                return true;
              }
              const rTitleNorm = String(r.title || r.testName || r.name || "")
                .trim()
                .toLowerCase();
              return scTitleNorm && rTitleNorm === scTitleNorm;
            });

            if (matchedReq) {
              usedAiRequestKeys.add(
                `${matchedReq.aiTestId}::${matchedReq.scenarioId || matchedReq.title}`,
              );
            }

            const mergedSc = {
              ...matchedReq,
              ...sc,
              title:
                sc.title ||
                sc.name ||
                matchedReq?.title ||
                `${epMethod} ${epPath} scenario`,
              aiTestId: sc.aiTestId || matchedReq?.aiTestId || null,
              scenarioId: sc.scenarioId || matchedReq?.scenarioId || null,
              version: sc.version ?? matchedReq?.version ?? 1,
              code: sc.code || matchedReq?.code || "",
              fullFileCode: sc.fullFileCode || matchedReq?.fullFileCode || "",
              filePath:
                sc.filePath || sc.testFile || matchedReq?.filePath || null,
              origin:
                sc.origin ||
                matchedReq?.origin ||
                (sc.aiTestId || matchedReq?.aiTestId
                  ? "AI"
                  : "PROJECT_EXISTING"),
              enabled:
                sc.enabled !== undefined
                  ? sc.enabled !== false
                  : matchedReq?.enabled !== false,
              userEdited: Boolean(sc.userEdited || matchedReq?.userEdited),
              expectedStatus:
                sc.expectedStatus ?? matchedReq?.expectedStatus ?? null,
              expectedStatuses:
                sc.expectedStatuses ?? matchedReq?.expectedStatuses ?? null,
              method: epMethod,
              path: epPath,
            };

            const idKey = mergedSc.scenarioId
              ? `${mergedSc.aiTestId || "ep"}::${mergedSc.scenarioId}`
              : null;
            const titleKey = scTitleNorm
              ? `${epMethod}::${epPath}::${scTitleNorm}`
              : null;

            if (
              (idKey && seenScenarioIds.has(idKey)) ||
              (titleKey && seenTitles.has(titleKey))
            ) {
              continue;
            }
            if (idKey) seenScenarioIds.add(idKey);
            if (titleKey) seenTitles.add(titleKey);
            merged.push(mergedSc);
          }

          // 2. Append any remaining matchingAiReqs not yet in baseScenarios
          for (const req of matchingAiReqs) {
            const reqKey = `${req.aiTestId}::${req.scenarioId || req.title}`;
            const reqTitleNorm = String(
              req.title || req.testName || req.name || "",
            )
              .trim()
              .toLowerCase();
            const idKey = req.scenarioId
              ? `${req.aiTestId}::${req.scenarioId}`
              : null;
            const titleKey = reqTitleNorm
              ? `${epMethod}::${epPath}::${reqTitleNorm}`
              : null;

            if (
              (idKey && seenScenarioIds.has(idKey)) ||
              (titleKey && seenTitles.has(titleKey))
            ) {
              usedAiRequestKeys.add(reqKey);
              continue;
            }
            if (idKey) seenScenarioIds.add(idKey);
            if (titleKey) seenTitles.add(titleKey);
            usedAiRequestKeys.add(reqKey);
            merged.push({
              ...req,
              title:
                req.title ||
                req.testName ||
                req.name ||
                `${epMethod} ${epPath} scenario`,
              status: req.status || "READY",
              method: epMethod,
              path: epPath,
            });
          }

          scenarioCounter += merged.length;

          return {
            ...ep,
            scenarios: merged,
            scenarioCount: merged.length,
          };
        });

        const leftover = allAiRequests.filter(
          (req) =>
            !usedAiRequestKeys.has(
              `${req.aiTestId}::${req.scenarioId || req.title}`,
            ),
        );
        scenarioCounter += leftover.length;

        return {
          enrichedEndpoints: mappedEndpoints,
          unmappedScenarios: leftover,
          totalScenarioCount: scenarioCounter,
        };
      }, [endpoints, aiTests]);

    const modules = useMemo(() => {
      const set = new Set();
      enrichedEndpoints.forEach((ep) => {
        if (ep.module) set.add(ep.module);
      });
      return ["ALL", ...Array.from(set).sort()];
    }, [enrichedEndpoints]);

    const getEndpointStatus = (ep) => {
      const raw = (ep.status || "").toUpperCase();
      const scenarios = ep.scenarios || [];
      const hasFailed =
        raw === "FAILED" ||
        raw === "FAIL" ||
        scenarios.some((s) => {
          const st = (s.status || "").toUpperCase();
          return st === "FAILED" || st === "FAIL";
        });
      if (hasFailed) return "FAIL";

      const hasPassed =
        raw === "COVERED" ||
        raw === "PARTIAL" ||
        raw === "PASS" ||
        raw === "PASSED" ||
        ep.covered === true ||
        scenarios.some((s) => {
          const st = (s.status || "").toUpperCase();
          return st === "PASSED" || st === "PASS";
        });
      if (hasPassed) {
        const cov = getEndpointCaseCoverage(ep, scenarios);
        if (!cov.isFullyVerified) {
          return "PARTIAL";
        }
        return "PASS";
      }

      return "UNCOVERED";
    };

    const filteredEndpoints = useMemo(() => {
      return enrichedEndpoints.filter((ep) => {
        const m = (ep.method || "GET").toUpperCase();
        if (methodFilter !== "ALL" && m !== methodFilter) return false;
        if (moduleFilter !== "ALL" && ep.module !== moduleFilter) return false;

        const status = getEndpointStatus(ep);
        if (statusFilter === "PASS" && status !== "PASS") return false;
        if (statusFilter === "PARTIAL" && status !== "PARTIAL") return false;
        if (statusFilter === "FAIL" && status !== "FAIL") return false;
        if (
          statusFilter === "UNCOVERED" &&
          status !== "UNCOVERED" &&
          status !== "READY"
        )
          return false;

        if (searchQuery.trim()) {
          const q = searchQuery.toLowerCase();
          const pathMatch = (ep.path || "").toLowerCase().includes(q);
          const ctrlMatch = (ep.controller || ep.handler || "")
            .toLowerCase()
            .includes(q);
          const fileMatch = (ep.file || ep.sourceFile || "")
            .toLowerCase()
            .includes(q);
          const modMatch = (ep.module || "").toLowerCase().includes(q);
          const scenarioMatch = (ep.scenarios || []).some((sc) =>
            (sc.title || sc.name || "").toLowerCase().includes(q),
          );
          return (
            pathMatch || ctrlMatch || fileMatch || modMatch || scenarioMatch
          );
        }

        return true;
      });
    }, [
      enrichedEndpoints,
      methodFilter,
      statusFilter,
      moduleFilter,
      searchQuery,
    ]);

    const stats = useMemo(() => {
      const total = enrichedEndpoints.length;
      const passed = enrichedEndpoints.filter(
        (e) => getEndpointStatus(e) === "PASS",
      ).length;
      const failed = enrichedEndpoints.filter(
        (e) => getEndpointStatus(e) === "FAIL",
      ).length;
      const ready = enrichedEndpoints.filter(
        (e) => getEndpointStatus(e) === "READY",
      ).length;
      const uncovered = Math.max(0, total - passed - failed - ready);
      return { total, passed, failed, ready, uncovered };
    }, [enrichedEndpoints]);

    const toggleLogicSnippet = (key) => {
      setExpandedLogicKeys((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
    };

    const toggleRow = (key) => {
      setExpandedRows((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
    };

    const expandAll = () => {
      setExpandedRows(
        new Set(
          filteredEndpoints.map(
            (ep, idx) => `${ep.method || "GET"}-${ep.path}-${idx}`,
          ),
        ),
      );
    };

    const collapseAll = () => {
      setExpandedRows(new Set());
    };

    const handleCopyCode = (key, text) => {
      if (!text) return;
      navigator.clipboard?.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1500);
    };

    const knownUnmappedKeysRef = useRef(new Set());

    useEffect(() => {
      if (unmappedScenarios.length === 0) {
        knownUnmappedKeysRef.current = new Set();
        return;
      }
      const currentKeys = unmappedScenarios
        .map((sc) => getScenarioIdentityKey(sc, UNMAPPED_PARENT_KEY))
        .filter(Boolean);
      const hasNewUnmapped = currentKeys.some(
        (k) => !knownUnmappedKeysRef.current.has(k),
      );
      knownUnmappedKeysRef.current = new Set(currentKeys);

      const allEndpointsCurrentlySelected =
        enrichedEndpoints.length > 0 &&
        enrichedEndpoints.every((ep) =>
          selectedEndpointKeys.has(getEpIdentityKey(ep)),
        );
      if (hasNewUnmapped && allEndpointsCurrentlySelected) {
        setSelectedEndpointKeys((prev) => {
          const next = new Set(prev);
          next.add(UNMAPPED_PARENT_KEY);
          return next;
        });
        setSelectedScenarioKeys((prev) => {
          const next = new Set(prev);
          for (const k of currentKeys) next.add(k);
          return next;
        });
      }
    }, [unmappedScenarios, enrichedEndpoints, selectedEndpointKeys]);

    useImperativeHandle(
      ref,
      () => ({
        selectAllEndpoints: () => {
          const parents = new Set();
          const children = new Set();
          for (const ep of enrichedEndpoints) {
            const epKey = getEpIdentityKey(ep);
            parents.add(epKey);
            for (const sc of ep.scenarios || []) {
              const scKey = getScenarioIdentityKey(sc, epKey);
              if (scKey) children.add(scKey);
            }
          }
          if (unmappedScenarios.length > 0) {
            parents.add(UNMAPPED_PARENT_KEY);
            for (const sc of unmappedScenarios) {
              const scKey = getScenarioIdentityKey(sc, UNMAPPED_PARENT_KEY);
              if (scKey) children.add(scKey);
            }
          }
          setSelectedEndpointKeys(parents);
          setSelectedScenarioKeys(children);
        },
      }),
      [enrichedEndpoints, unmappedScenarios],
    );

    const toggleSelectEndpoint = (epKey) => {
      if (epKey === UNMAPPED_PARENT_KEY) {
        const next = toggleParentSelection({
          parentKey: UNMAPPED_PARENT_KEY,
          childKeys: unmappedScenarios.map((sc) =>
            getScenarioIdentityKey(sc, UNMAPPED_PARENT_KEY),
          ),
          parents: selectedEndpointKeys,
          children: selectedScenarioKeys,
        });
        setSelectedEndpointKeys(next.parents);
        setSelectedScenarioKeys(next.children);
        return;
      }
      const targetEp = enrichedEndpoints.find(
        (ep) => getEpIdentityKey(ep) === epKey,
      );
      const next = toggleParentSelection({
        parentKey: epKey,
        childKeys: (targetEp?.scenarios || []).map((sc) =>
          getScenarioIdentityKey(sc, epKey),
        ),
        parents: selectedEndpointKeys,
        children: selectedScenarioKeys,
      });
      setSelectedEndpointKeys(next.parents);
      setSelectedScenarioKeys(next.children);
    };

    const includeUnmappedInBulkSelect =
      unmappedScenarios.length > 0 &&
      methodFilter === "ALL" &&
      statusFilter === "ALL" &&
      moduleFilter === "ALL" &&
      !searchQuery.trim();

    const toggleSelectAllFiltered = () => {
      const filteredKeys = filteredEndpoints.map(getEpIdentityKey);
      const allEndpointsChecked =
        filteredKeys.length > 0 &&
        filteredKeys.every((k) => selectedEndpointKeys.has(k));
      const allChecked =
        allEndpointsChecked &&
        (!includeUnmappedInBulkSelect ||
          selectedEndpointKeys.has(UNMAPPED_PARENT_KEY));
      const items = filteredEndpoints.map((ep) => {
        const epKey = getEpIdentityKey(ep);
        return {
          parentKey: epKey,
          childKeys: (ep.scenarios || []).map((sc) =>
            getScenarioIdentityKey(sc, epKey),
          ),
        };
      });
      if (includeUnmappedInBulkSelect) {
        items.push({
          parentKey: UNMAPPED_PARENT_KEY,
          childKeys: unmappedScenarios.map((sc) =>
            getScenarioIdentityKey(sc, UNMAPPED_PARENT_KEY),
          ),
        });
      }
      const next = toggleAllParentsSelection({
        items,
        allSelected: allChecked,
        parents: selectedEndpointKeys,
        children: selectedScenarioKeys,
      });
      setSelectedEndpointKeys(next.parents);
      setSelectedScenarioKeys(next.children);
    };

    const selectedEndpointsList = useMemo(
      () =>
        enrichedEndpoints.filter((ep) =>
          selectedEndpointKeys.has(getEpIdentityKey(ep)),
        ),
      [enrichedEndpoints, selectedEndpointKeys],
    );

    const toggleSelectScenario = (scKey, ep = null) => {
      const isUnmappedParent = ep === UNMAPPED_PARENT_KEY;
      const epKey = isUnmappedParent
        ? UNMAPPED_PARENT_KEY
        : ep
          ? getEpIdentityKey(ep)
          : null;
      const siblingList = isUnmappedParent
        ? unmappedScenarios
        : ep?.scenarios || [];
      const next = toggleChildSelection({
        childKey: scKey,
        parentKey: epKey,
        siblingKeys: siblingList.map((sc) =>
          getScenarioIdentityKey(sc, epKey),
        ),
        parents: selectedEndpointKeys,
        children: selectedScenarioKeys,
      });
      setSelectedEndpointKeys(next.parents);
      setSelectedScenarioKeys(next.children);
    };

    const selectedScenariosList = useMemo(() => {
      if (selectedEndpointKeys.size === 0 && selectedScenarioKeys.size === 0) {
        return [];
      }
      const list = [];
      for (const ep of enrichedEndpoints) {
        const epKey = getEpIdentityKey(ep);
        const parentSelected = selectedEndpointKeys.has(epKey);
        for (const sc of ep.scenarios || []) {
          const scKey = getScenarioIdentityKey(sc, epKey);
          if (parentSelected || selectedScenarioKeys.has(scKey)) {
            list.push(sc);
          }
        }
      }
      const unmappedParentSelected =
        selectedEndpointKeys.has(UNMAPPED_PARENT_KEY);
      for (const sc of unmappedScenarios) {
        const scKey = getScenarioIdentityKey(sc, UNMAPPED_PARENT_KEY);
        if (unmappedParentSelected || selectedScenarioKeys.has(scKey)) {
          list.push(sc);
        }
      }
      return list;
    }, [
      enrichedEndpoints,
      unmappedScenarios,
      selectedEndpointKeys,
      selectedScenarioKeys,
    ]);

    const selectedDraftScenarios = useMemo(
      () => selectedScenariosList.filter(isAiGeneratedScenario),
      [selectedScenariosList],
    );

    const selectedProjectScenarios = useMemo(
      () => selectedScenariosList.filter((sc) => !isAiGeneratedScenario(sc)),
      [selectedScenariosList],
    );

    // Two-step deletion: delete AI drafts first; once only project tests remain, allow workspace-only deletion.
    const deletableSelectedScenarios =
      selectedDraftScenarios.length > 0
        ? selectedDraftScenarios
        : selectedProjectScenarios;
    const isProjectOnlyBulkDelete =
      selectedDraftScenarios.length === 0 &&
      selectedProjectScenarios.length > 0;

    const selectedHasScenarios = selectedEndpointsList.some(
      (ep) => (ep.scenarios || []).length > 0,
    );

    // STATE 1: Not yet scanned & 0 endpoints loaded
    if (!hasScanned && enrichedEndpoints.length === 0) {
      return (
        <div className="bg-[var(--color-surface)] border border-[var(--color-border)] rounded-lg overflow-hidden">
          <div className="px-5 py-3 border-b border-[var(--color-border)] bg-[var(--color-surface-secondary)] flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Layers className="w-4 h-4 text-[var(--color-text-secondary)]" />
              <h3 className="text-xs font-semibold text-[var(--color-text)]">
                Endpoints Matrix
              </h3>
            </div>
            <span className="px-2 py-0.5 rounded bg-[var(--color-bg)] border border-[var(--color-border)] text-[11px] font-mono text-[var(--color-text-muted)]">
              Awaiting scan
            </span>
          </div>

          <div className="py-12 px-6 max-w-2xl mx-auto">
            <div className="text-center mb-7">
              <h4 className="text-sm font-semibold text-[var(--color-text)] tracking-tight mb-1.5">
                API route discovery is running automatically
              </h4>
              <p className="text-xs text-[var(--color-text-secondary)] max-w-md mx-auto leading-relaxed">
                CovAI is indexing route handlers and API metadata in the
                background. This view will update automatically when discovery
                is complete; use Refresh in the workspace header if needed.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-6">
              <div className="p-3.5 rounded-md bg-[var(--color-bg)] border border-[var(--color-border)]">
                <div className="flex items-center gap-2 text-xs font-semibold text-[var(--color-text)] mb-1">
                  <Radar className="w-3.5 h-3.5 text-[var(--color-text-secondary)]" />
                  <span>1. Discover API routes</span>
                </div>
                <p className="text-[11px] text-[var(--color-text-muted)] leading-relaxed m-0">
                  Extracts HTTP methods, paths, controller names, and source
                  handler code without executing tests.
                </p>
              </div>
              <div className="p-3.5 rounded-md bg-[var(--color-bg)] border border-[var(--color-border)]">
                <div className="flex items-center gap-2 text-xs font-semibold text-[var(--color-text)] mb-1">
                  <Terminal className="w-3.5 h-3.5 text-[var(--color-text-muted)]" />
                  <span>2. Run or generate tests</span>
                </div>
                <p className="text-[11px] text-[var(--color-text-muted)] leading-relaxed m-0">
                  Measure Supertest coverage per endpoint, generate missing
                  scenarios, and apply passing tests to your repo.
                </p>
              </div>
            </div>

            <div className="flex justify-center">
              <span className="inline-flex items-center gap-2 px-4 py-2 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] text-xs font-medium text-[var(--color-text-secondary)]">
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                <span>Background discovery in progress</span>
              </span>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className="space-y-3">
        {/* ── Filter & Batch Toolbar (mirrors Unit & System) ── */}
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            {/* Search + Status Pills + Method Filter */}
            <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[260px]">
              <div className="relative flex-1 min-w-[220px] max-w-md">
                <Search
                  size={13}
                  className="text-[var(--color-text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2"
                />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Filter by route path, handler, source file, or scenario..."
                  className="w-full pl-8 pr-3 py-1.5 rounded-md bg-[var(--color-bg)] border border-[var(--color-border)] text-xs text-[var(--color-text)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-primary)]"
                />
              </div>

              <div className="inline-flex items-center rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] p-0.5 text-[11px]">
                {[
                  { id: "ALL", label: "All" },
                  { id: "PASS", label: "Pass" },
                  { id: "PARTIAL", label: "Partial" },
                  { id: "FAIL", label: "Fail" },
                  { id: "UNCOVERED", label: "Uncovered" },
                ].map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => setStatusFilter(s.id)}
                    className={`px-2 py-1 rounded text-[11px] font-medium transition-colors cursor-pointer ${
                      statusFilter === s.id
                        ? "bg-[var(--color-surface)] text-[var(--color-text)] shadow-xs"
                        : "text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
                    }`}
                  >
                    {s.label}
                  </button>
                ))}
              </div>

              {/* HTTP Method Filter */}
              <div className="inline-flex items-center gap-0.5 bg-[var(--color-bg)] p-0.5 rounded-md border border-[var(--color-border)]">
                {HTTP_METHODS.map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setMethodFilter(m)}
                    className={`px-2 py-1 rounded text-[10px] font-mono font-bold transition-colors cursor-pointer ${
                      methodFilter === m
                        ? "bg-[var(--color-surface)] text-[var(--color-text)] shadow-xs"
                        : "text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
                    }`}
                  >
                    {m}
                  </button>
                ))}
              </div>

              {modules.length > 2 && (
                <select
                  value={moduleFilter}
                  onChange={(e) => setModuleFilter(e.target.value)}
                  className="px-2.5 py-1.5 text-[11px] bg-[var(--color-bg)] border border-[var(--color-border)] rounded-md text-[var(--color-text-secondary)] focus:outline-none focus:border-[var(--color-primary)] font-mono"
                >
                  {modules.map((mod) => (
                    <option key={mod} value={mod}>
                      {mod === "ALL" ? "All modules" : mod.toUpperCase()}
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>

          {/* Unified action row: all matrix actions stay below the filters. */}
          <div className={TEST_UI.actionRow}>
            <div className={TEST_UI.actionSummary}>
              {selectedEndpointsList.length > 0 && (
                <span>
                  <span className="font-semibold text-[var(--color-text)]">
                    {selectedEndpointsList.length}
                  </span>{" "}
                  {selectedEndpointsList.length === 1
                    ? "endpoint"
                    : "endpoints"}
                </span>
              )}
              {selectedEndpointsList.length > 0 &&
                selectedScenariosList.length > 0 && (
                  <span className="text-[var(--color-text-muted)]">·</span>
                )}
              {selectedScenariosList.length > 0 && (
                <span>
                  <span className="font-semibold text-[var(--color-text)]">
                    {selectedScenariosList.length}
                  </span>{" "}
                  {selectedScenariosList.length === 1
                    ? "scenario"
                    : "scenarios"}
                </span>
              )}
              <span className="text-[var(--color-text-muted)]">
                {selectedEndpointsList.length > 0 ||
                selectedScenariosList.length > 0
                  ? "selected"
                  : `${enrichedEndpoints.length} endpoint(s)`}
              </span>
            </div>

            <div className={TEST_UI.actionGroup}>
              {onScanEndpoints && (
                <button
                  type="button"
                  onClick={onScanEndpoints}
                  disabled={isScanning || isRunning}
                  title="Rescan Express/Node AST to discover API routes and controllers"
                  className={TEST_UI.btnWhite}
                >
                  <RefreshCw
                    size={12}
                    className={isScanning ? "animate-spin" : ""}
                  />
                  <span>{isScanning ? "Scanning..." : "Rescan APIs"}</span>
                </button>
              )}

              {selectedEndpointsList.length === 0 && onGenerateAllTests ? (
                <button
                  type="button"
                  onClick={onGenerateAllTests}
                  disabled={isGenerating || isRunning}
                  title="Generate AI integration test scenarios for uncovered endpoints"
                  className={TEST_UI.btnWhite}
                >
                  {isGenerating ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : (
                    <Plus size={12} />
                  )}
                  <span>{isGenerating ? "Generating..." : "Generate All"}</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => onGenerateSelected?.(selectedEndpointsList)}
                  disabled={
                    !onGenerateSelected ||
                    selectedEndpointsList.length === 0 ||
                    isGenerating ||
                    isRunning
                  }
                  title="Generate AI integration test scenarios for selected endpoints"
                  className={TEST_UI.btnWhite}
                >
                  {isGenerating ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : (
                    <Plus size={12} />
                  )}
                  <span className="tabular-nums">
                    Generate Selected ({selectedEndpointsList.length})
                  </span>
                </button>
              )}

              <button
                type="button"
                onClick={() =>
                  selectedScenariosList.length > 0
                    ? onRunSelectedScenarios?.(selectedScenariosList)
                    : onRunSelected?.(selectedEndpointsList)
                }
                disabled={
                  isRunning ||
                  isGenerating ||
                  (selectedScenariosList.length > 0
                    ? !onRunSelectedScenarios
                    : !onRunSelected || selectedEndpointsList.length === 0)
                }
                title="Run selected integration tests in isolated runner"
                className={TEST_UI.btnWhite}
              >
                <Play size={11} fill="currentColor" />
                <span className="tabular-nums">
                  Run Selected Tests (
                  {selectedScenariosList.length > 0
                    ? selectedScenariosList.length
                    : selectedEndpointsList.length}
                  )
                </span>
              </button>

              {(onApplySelectedScenarios || onApplyScenario) && (
                <button
                  type="button"
                  onClick={() => {
                    if (onApplySelectedScenarios) {
                      onApplySelectedScenarios(selectedDraftScenarios);
                    } else if (onApplyScenario && selectedDraftScenarios[0]) {
                      onApplyScenario(selectedDraftScenarios[0]);
                    }
                  }}
                  disabled={
                    selectedDraftScenarios.length === 0 ||
                    isRunning ||
                    isGenerating ||
                    isDeletingSelected
                  }
                  title={
                    selectedDraftScenarios.length > 0
                      ? `Apply ${selectedDraftScenarios.length} selected AI draft(s) to repository files`
                      : "Select AI-generated draft scenarios to apply to repository"
                  }
                  className={TEST_UI.btnWhite}
                >
                  <Check size={12} />
                  <span className="tabular-nums">
                    Apply Selected Drafts ({selectedDraftScenarios.length})
                  </span>
                </button>
              )}

              {pendingOpsCount > 0 && onApplyPendingChanges && (
                <button
                  type="button"
                  onClick={onApplyPendingChanges}
                  disabled={isApplyingPending || isRunning}
                  className={TEST_UI.btnWhite}
                  title="Apply staged UI edits and additions to repository source"
                >
                  {isApplyingPending ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : (
                    <Check size={12} />
                  )}
                  <span className="tabular-nums">
                    {isApplyingPending
                      ? "Applying..."
                      : `Apply Changes (${pendingOpsCount})`}
                  </span>
                </button>
              )}

              <button
                type="button"
                onClick={() =>
                  setPendingDelete({
                    kind: "bulk",
                    items: deletableSelectedScenarios,
                    protectedCount:
                      selectedDraftScenarios.length > 0
                        ? selectedProjectScenarios.length
                        : 0,
                    isProjectOnly: isProjectOnlyBulkDelete,
                  })
                }
                disabled={
                  !onDeleteSelectedScenarios ||
                  deletableSelectedScenarios.length === 0 ||
                  isDeletingSelected ||
                  isRunning ||
                  isGenerating
                }
                title={
                  isProjectOnlyBulkDelete
                    ? `Remove ${deletableSelectedScenarios.length} project test${deletableSelectedScenarios.length === 1 ? "" : "s"} from draft view (source files untouched)`
                    : `Delete ${deletableSelectedScenarios.length} AI-generated scenario${deletableSelectedScenarios.length === 1 ? "" : "s"}`
                }
                className={TEST_UI.btnWhite}
              >
                <Trash2 size={12} />
                <span className="tabular-nums">
                  Delete ({deletableSelectedScenarios.length})
                </span>
              </button>

              <button
                type="button"
                onClick={expandedRows.size > 0 ? collapseAll : expandAll}
                className={TEST_UI.btnWhite}
              >
                <ChevronsUpDown size={12} />
                <span>
                  {expandedRows.size > 0 ? "Collapse all" : "Expand all"}
                </span>
              </button>
            </div>
          </div>
        </div>

        {/* Unified 6-Column Route Table Card */}
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[var(--color-border)] bg-[var(--color-bg)]/60 text-[11px] font-medium text-[var(--color-text-muted)]">
                  <th className="py-2.5 pl-4 pr-2 w-10">
                    <input
                      type="checkbox"
                      aria-label="Select all visible endpoints"
                      checked={
                        filteredEndpoints.length > 0 &&
                        filteredEndpoints.every((ep) =>
                          selectedEndpointKeys.has(getEpIdentityKey(ep)),
                        ) &&
                        (!includeUnmappedInBulkSelect ||
                          selectedEndpointKeys.has(UNMAPPED_PARENT_KEY))
                      }
                      onChange={toggleSelectAllFiltered}
                      className="rounded border-[var(--color-border)] bg-[var(--color-bg)] accent-[var(--color-text)] cursor-pointer"
                    />
                  </th>
                  <th className="py-2.5 px-3">Endpoint</th>
                  <th className="py-2.5 px-3 w-52">Handler</th>
                  <th className="py-2.5 px-3 w-28">Status</th>
                  <th className="py-2.5 px-3 w-24 text-right">Scenarios</th>
                  <th className="py-2.5 pl-3 pr-4 w-24 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--color-border)] text-xs">
                {filteredEndpoints.length === 0 ? (
                  <tr>
                    <td
                      colSpan={6}
                      className="py-12 text-center text-[var(--color-text-muted)] font-mono text-xs"
                    >
                      {enrichedEndpoints.length === 0
                        ? "No Express/Node API endpoints were detected in this snapshot."
                        : "No API endpoints match the current filter criteria."}
                    </td>
                  </tr>
                ) : (
                  filteredEndpoints.map((ep, idx) => {
                    const method = (ep.method || "GET").toUpperCase();
                    const rowKey = `${method}-${ep.path}-${idx}`;
                    const isExpanded = expandedRows.has(rowKey);
                    const status = getEndpointStatus(ep);
                    const scenarios = ep.scenarios || [];
                    const scenarioCount = scenarios.length;
                    const epActionKey = getEpIdentityKey(ep);
                    const isSelected = selectedEndpointKeys.has(epActionKey);
                    const isThisGenerating =
                      isGenerating && generatingKey === epActionKey;
                    const isThisRunning =
                      isRunning && runningKey === epActionKey;
                    const sourceFile =
                      ep.file ||
                      ep.sourceFile ||
                      ep.source?.sourceFile ||
                      "express-router";
                    const epCaseCov = getEndpointCaseCoverage(ep, scenarios);
                    const sourceLine = ep.source?.sourceLine || ep.line || null;
                    const hasLogicSnippet = Boolean(
                      ep.source?.controllerSnippet || ep.source?.routeSnippet,
                    );
                    const showLogic =
                      hasLogicSnippet &&
                      (expandedLogicKeys.has(rowKey) || scenarioCount === 0);

                    return (
                      <React.Fragment key={rowKey}>
                        <tr
                          onClick={() => toggleRow(rowKey)}
                          className={`group transition-colors cursor-pointer ${
                            isExpanded
                              ? "bg-[var(--color-surface-secondary)]/50"
                              : isSelected
                                ? "bg-[var(--color-surface-secondary)]/45"
                                : "hover:bg-[var(--color-surface-secondary)]/30"
                          }`}
                        >
                          <td
                            className="py-3.5 pl-4 pr-2 text-[var(--color-text-muted)] align-top"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <div className="flex items-center gap-2 pt-0.5">
                              <input
                                type="checkbox"
                                aria-label={`Select ${method} ${ep.path}`}
                                checked={isSelected}
                                onChange={() =>
                                  toggleSelectEndpoint(epActionKey)
                                }
                                className="rounded border-[var(--color-border)] bg-[var(--color-bg)] accent-[var(--color-text)] cursor-pointer"
                              />
                              <button
                                type="button"
                                onClick={() => toggleRow(rowKey)}
                                className="text-[var(--color-text-muted)] hover:text-[var(--color-text)] cursor-pointer"
                              >
                                {isExpanded ? (
                                  <ChevronDown className="w-3.5 h-3.5 text-[var(--color-primary)]" />
                                ) : (
                                  <ChevronRight className="w-3.5 h-3.5 group-hover:text-[var(--color-text)]" />
                                )}
                              </button>
                            </div>
                          </td>

                          {/* Endpoint (Method + Path + Description) */}
                          <td className="py-3 px-3 align-top">
                            <div className="flex items-center gap-2.5">
                              <span
                                className={`inline-flex items-center justify-center w-14 py-0.5 rounded text-[10px] font-mono font-semibold border shrink-0 ${
                                  METHOD_STYLES[method] || METHOD_STYLES.DEFAULT
                                }`}
                              >
                                {method}
                              </span>
                              <span className="font-mono text-[13px] font-medium text-[var(--color-text)] tracking-tight">
                                {ep.path}
                              </span>
                              {ep.authRequired && (
                                <span
                                  title="Authentication Middleware Detected"
                                  className="px-1.5 py-0.2 rounded text-[10px] font-mono bg-[var(--color-bg)] text-[var(--color-text-muted)] border border-[var(--color-border)]"
                                >
                                  auth
                                </span>
                              )}
                            </div>
                            {ep.description &&
                              !isBoilerplateDescription(ep.description) && (
                                <p className="text-[11px] text-[var(--color-text-muted)] mt-1 pl-[66px] line-clamp-1 font-sans">
                                  {ep.description}
                                </p>
                              )}
                          </td>

                          {/* Handler + Source File merged cleanly */}
                          <td className="py-3.5 px-3 align-top">
                            <div className="font-mono text-[11px] text-[var(--color-text-secondary)] truncate max-w-[190px]">
                              {ep.controller ||
                                ep.handler ||
                                "anonymousHandler"}
                            </div>
                            <button
                              type="button"
                              onClick={(e) => {
                                if (
                                  onOpenSourceFile &&
                                  sourceFile &&
                                  sourceFile !== "express-router"
                                ) {
                                  e.stopPropagation();
                                  onOpenSourceFile(sourceFile, sourceLine || 1);
                                }
                              }}
                              className={`mt-0.5 inline-flex items-center gap-1 font-mono text-[10px] text-[var(--color-text-muted)] ${
                                onOpenSourceFile &&
                                sourceFile !== "express-router"
                                  ? "hover:text-[var(--color-primary)] hover:underline cursor-pointer"
                                  : "cursor-default"
                              }`}
                              title={sourceFile}
                            >
                              <FileCode className="w-2.5 h-2.5 shrink-0 opacity-70" />
                              <span className="truncate max-w-[175px]">
                                {sourceFile}
                                {sourceLine ? `:${sourceLine}` : ""}
                              </span>
                            </button>
                            {onOpenArchitecture &&
                              sourceFile !== "express-router" && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onOpenArchitecture(sourceFile);
                                  }}
                                  className="mt-0.5 flex items-center gap-1 font-mono text-[10px] text-[var(--color-text-muted)] hover:text-[var(--color-primary)] hover:underline transition-colors duration-150 cursor-pointer"
                                  title={`View ${sourceFile} in Architecture`}
                                >
                                  <Network className="w-2.5 h-2.5 shrink-0 opacity-70" />
                                  <span>View in Architecture</span>
                                </button>
                              )}
                          </td>

                          {/* Clean Status Indicator */}
                          <td className="py-3.5 px-3 align-top">
                            <div className="pt-0.5">
                              {status === "PASS" ? (
                                <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--color-text-secondary)]">
                                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500/65" />
                                  Covered
                                </span>
                              ) : status === "PARTIAL" ? (
                                <span
                                  className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--color-text-muted)] font-mono tabular-nums"
                                  title={`Missing required cases (${epCaseCov.passedCasesCount}/${epCaseCov.totalRequired} verified)`}
                                >
                                  <span className="w-1.5 h-1.5 rounded-full bg-[var(--color-text-muted)]/70" />
                                  Partial ({epCaseCov.passedCasesCount}/
                                  {epCaseCov.totalRequired})
                                </span>
                              ) : status === "FAIL" ? (
                                <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-rose-300/85">
                                  <span className="w-1.5 h-1.5 rounded-full bg-rose-400/75" />
                                  Failed
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1.5 text-[11px] text-[var(--color-text-muted)]">
                                  <span className="w-1.5 h-1.5 rounded-full bg-[var(--color-border-strong)]" />
                                  Uncovered
                                </span>
                              )}
                            </div>
                          </td>

                          {/* Scenarios Count */}
                          <td className="py-3.5 px-3 text-right font-mono tabular-nums text-[11px] align-top">
                            <div className="pt-0.5">
                              {scenarioCount === 0 ? (
                                <span className="text-[var(--color-text-muted)]">
                                  —
                                </span>
                              ) : (
                                <span className="text-[var(--color-text-secondary)]">
                                  {scenarioCount}{" "}
                                  {scenarioCount === 1 ? "test" : "tests"}
                                </span>
                              )}
                            </div>
                          </td>

                          {/* Quiet Row Actions */}
                          <td
                            className="py-3.5 pl-3 pr-4 text-right align-top"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <div className="inline-flex items-center justify-end gap-1 opacity-80 group-hover:opacity-100 transition-opacity">
                              {onSimulateEndpoint && (
                                <button
                                  type="button"
                                  onClick={() => onSimulateEndpoint(ep)}
                                  title="Open API flow simulation diagram"
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium text-[var(--color-text-secondary)] hover:text-[var(--color-primary)] hover:bg-[var(--color-surface-secondary)] transition-colors cursor-pointer"
                                >
                                  <Network className="w-3 h-3" />
                                  <span>Flow</span>
                                </button>
                              )}
                              {onOpenAddScenario && (
                                <button
                                  type="button"
                                  onClick={() => onOpenAddScenario(ep)}
                                  disabled={isRunning}
                                  title="Add a test scenario for this endpoint"
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium text-[var(--color-text-secondary)] hover:text-[var(--color-text)] hover:bg-[var(--color-surface-secondary)] transition-colors cursor-pointer"
                                >
                                  <Plus className="w-3 h-3" />
                                  <span>Add</span>
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>

                        {/* Expanded API Details, Logic Code & Scenarios */}
                        {isExpanded && (
                          <tr className="bg-[var(--color-bg)]">
                            <td colSpan={6} className="p-0">
                              <div className="px-6 py-4 border-l-2 border-[var(--color-border-strong)] space-y-3.5">
                                {/* Compact Contract Metadata + Handler Code Toggle */}
                                <div className="flex flex-wrap items-center justify-between gap-3 text-[11px] font-mono text-[var(--color-text-muted)] pb-2.5 border-b border-[var(--color-border)]/70">
                                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                                    {(
                                      ep.source?.behaviorEvidence?.bodyParams ||
                                      []
                                    ).length > 0 && (
                                      <span>
                                        Body:{" "}
                                        <span className="text-[var(--color-text-secondary)]">
                                          {ep.source.behaviorEvidence.bodyParams.join(
                                            ", ",
                                          )}
                                        </span>
                                      </span>
                                    )}
                                    {(
                                      ep.source?.behaviorEvidence?.pathParams ||
                                      ep.source?.params ||
                                      []
                                    ).length > 0 && (
                                      <span>
                                        Params:{" "}
                                        <span className="text-[var(--color-text-secondary)]">
                                          {(
                                            ep.source?.behaviorEvidence
                                              ?.pathParams || ep.source?.params
                                          ).join(", ")}
                                        </span>
                                      </span>
                                    )}
                                    {(
                                      ep.source?.behaviorEvidence
                                        ?.queryParams ||
                                      ep.source?.queryParams ||
                                      []
                                    ).length > 0 && (
                                      <span>
                                        Query:{" "}
                                        <span className="text-[var(--color-text-secondary)]">
                                          {(
                                            ep.source?.behaviorEvidence
                                              ?.queryParams ||
                                            ep.source?.queryParams
                                          ).join(", ")}
                                        </span>
                                      </span>
                                    )}
                                    <span>
                                      Status:{" "}
                                      <span className="text-[var(--color-text-secondary)]">
                                        {(
                                          ep.source?.behaviorEvidence
                                            ?.responseStatusCodes ||
                                          ep.source?.responseStatusCodes ||
                                          []
                                        ).join(", ") || "200"}
                                      </span>
                                    </span>
                                    {ep.source?.controllerFile && (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          onOpenSourceFile?.(
                                            ep.source.controllerFile,
                                            ep.source.controllerLine || 1,
                                          )
                                        }
                                        className="inline-flex items-center gap-1 hover:text-[var(--color-primary)] cursor-pointer"
                                      >
                                        <FileCode className="w-3 h-3" />
                                        <span>
                                          {ep.source.controllerFile
                                            .split(/[\\/]/)
                                            .pop()}
                                          {ep.source.controllerLine
                                            ? `:${ep.source.controllerLine}`
                                            : ""}
                                        </span>
                                      </button>
                                    )}
                                  </div>

                                  {hasLogicSnippet && (
                                    <button
                                      type="button"
                                      onClick={() => toggleLogicSnippet(rowKey)}
                                      className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] bg-[var(--color-surface)] hover:bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)] border border-[var(--color-border)] cursor-pointer transition-colors"
                                    >
                                      <Code2 className="w-3 h-3 text-[var(--color-primary)]" />
                                      <span>
                                        {showLogic
                                          ? "Hide Handler Code"
                                          : "Handler Code"}
                                      </span>
                                    </button>
                                  )}
                                </div>

                                {/* Collapsible Handler Logic Code */}
                                {showLogic && (
                                  <div className="rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] overflow-hidden">
                                    <div className="px-3 py-1.5 bg-[var(--color-surface-secondary)] border-b border-[var(--color-border)] flex items-center justify-between text-[11px] font-mono text-[var(--color-text-muted)]">
                                      <span>Handler Logic</span>
                                      <button
                                        type="button"
                                        onClick={() =>
                                          handleCopyCode(
                                            `logic-${rowKey}`,
                                            ep.source?.controllerSnippet ||
                                              ep.source?.routeSnippet,
                                          )
                                        }
                                        className="inline-flex items-center gap-1 text-[10px] hover:text-[var(--color-text)] cursor-pointer"
                                      >
                                        {copiedKey === `logic-${rowKey}` ? (
                                          <>
                                            <Check className="w-3 h-3 text-emerald-400" />
                                            <span>Copied</span>
                                          </>
                                        ) : (
                                          <>
                                            <Copy className="w-3 h-3" />
                                            <span>Copy</span>
                                          </>
                                        )}
                                      </button>
                                    </div>
                                    <pre className="p-3 text-[11px] font-mono text-[var(--color-text-secondary)] overflow-x-auto max-h-48 custom-scrollbar leading-relaxed">
                                      {ep.source?.controllerSnippet ||
                                        ep.source?.routeSnippet}
                                    </pre>
                                  </div>
                                )}

                                {/* Case Coverage & Execution Readiness Strip */}
                                <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] text-[11px] font-mono">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="text-[var(--color-text-muted)]">
                                      Cases ({epCaseCov.coveredCount}/
                                      {epCaseCov.totalRequired}):
                                    </span>
                                    {epCaseCov.cases.map((c) => (
                                      <span
                                        key={c.key}
                                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border ${
                                          c.covered
                                            ? "bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)] border-[var(--color-border)]"
                                            : "bg-transparent text-[var(--color-text-muted)] border-[var(--color-border)] border-dashed"
                                        }`}
                                      >
                                        <span
                                          className={
                                            c.covered
                                              ? "text-emerald-500/75"
                                              : "text-[var(--color-text-muted)]"
                                          }
                                        >
                                          {c.covered ? "✓" : "○"}
                                        </span>
                                        <span>{c.label}</span>
                                      </span>
                                    ))}
                                  </div>
                                  <div className="flex flex-wrap items-center gap-2 text-[var(--color-text-secondary)] tabular-nums">
                                    {scenarios.length === 0 ? (
                                      <span className="text-[var(--color-text-muted)]">
                                        No scenarios
                                      </span>
                                    ) : epCaseCov.passedCount +
                                        epCaseCov.failedCount ===
                                      0 ? (
                                      <span className="text-[var(--color-text-muted)]">
                                        {scenarios.length} ready • not run yet
                                      </span>
                                    ) : (
                                      <span>
                                        <span className="text-[var(--color-text-secondary)]">
                                          {epCaseCov.passedCount} passed
                                        </span>
                                        {epCaseCov.failedCount > 0 && (
                                          <span className="text-rose-300/85">
                                            {" "}
                                            · {epCaseCov.failedCount} failed
                                          </span>
                                        )}
                                        {epCaseCov.notRunCount > 0 && (
                                          <span className="text-[var(--color-text-muted)]">
                                            {" "}
                                            · {epCaseCov.notRunCount} pending
                                          </span>
                                        )}
                                      </span>
                                    )}
                                    {epCaseCov.redundantCount > 0 && (
                                      <span
                                        title="Multiple scenarios cover the same required case — duplicates can be removed."
                                        className="px-1.5 py-0.2 rounded border border-[var(--color-border)] bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)] text-[10px]"
                                      >
                                        {epCaseCov.redundantCount} duplicate
                                      </span>
                                    )}
                                    {epCaseCov.extraCount > 0 && (
                                      <span
                                        title="Supplementary scenarios outside the endpoint's required Cases list."
                                        className="px-1.5 py-0.2 rounded border border-dashed border-[var(--color-border)] text-[var(--color-text-muted)] text-[10px]"
                                      >
                                        {epCaseCov.extraCount} optional
                                      </span>
                                    )}
                                  </div>
                                </div>

                                {/* Test Scenarios Section (Shown after Run Coverage or if scenarios already exist) */}
                                {!hasAnalyzedCoverage &&
                                scenarios.length === 0 ? (
                                  <div className="px-4 py-3 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--color-text-secondary)]">
                                    <span>
                                      Test scenarios have not been scanned yet.
                                      Click{" "}
                                      <span className="font-semibold text-[var(--color-text)]">
                                        Run Coverage
                                      </span>{" "}
                                      above to scan existing tests, or select
                                      the checkbox on this row and click{" "}
                                      <span className="font-semibold text-[var(--color-text)]">
                                        Generate Tests
                                      </span>
                                      .
                                    </span>
                                  </div>
                                ) : scenarios.length > 0 ? (
                                  <div className="rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] divide-y divide-[var(--color-border)]/70 overflow-hidden">
                                    {scenarios.map((sc, sIdx) => {
                                      const scStatus = (
                                        sc.status || "READY"
                                      ).toUpperCase();
                                      const scPassed =
                                        scStatus === "PASSED" ||
                                        scStatus === "PASS";
                                      const scFailed =
                                        scStatus === "FAILED" ||
                                        scStatus === "FAIL";
                                      const catInfo = classifyScenario(sc);
                                      const caseAnnot =
                                        epCaseCov.scenarioAnnotations?.[sIdx] ||
                                        null;
                                      const scKey = `${rowKey}-sc-${sc.scenarioId || sIdx}`;
                                      const isCodeOpen =
                                        expandedScenarioCodeKey === scKey;
                                      const canMutate = Boolean(
                                        sc.aiTestId ||
                                        sc.scenarioId ||
                                        sc.title ||
                                        sc.testName,
                                      );
                                      const canDelete = Boolean(
                                        onDeleteScenario && canMutate,
                                      );
                                      const isEnabled = sc.enabled !== false;

                                      const scIdentityKey =
                                        getScenarioIdentityKey(
                                          sc,
                                          getEpIdentityKey(ep),
                                        );
                                      const isSelectedSc =
                                        isSelected ||
                                        selectedScenarioKeys.has(scIdentityKey);

                                      return (
                                        <div
                                          key={scKey}
                                          className={`px-3.5 py-2.5 space-y-1.5 ${!isEnabled ? "opacity-55" : ""}`}
                                        >
                                          <div className="flex flex-wrap items-center justify-between gap-2">
                                            <div className="flex items-center gap-2.5 min-w-0 flex-1">
                                              {/* Scenario Multi-Select Checkbox */}
                                              <input
                                                type="checkbox"
                                                checked={isSelectedSc}
                                                onChange={() =>
                                                  toggleSelectScenario(
                                                    scIdentityKey,
                                                    ep,
                                                  )
                                                }
                                                aria-label={`Select scenario ${sc.title || sIdx + 1}`}
                                                className="rounded border-[var(--color-border)] accent-[var(--color-text)] cursor-pointer shrink-0"
                                              />

                                              {/* Pass/Fail Status Icon */}
                                              {scPassed ? (
                                                <CheckCircle2 className="w-3.5 h-3.5 text-[var(--color-text-secondary)] shrink-0" />
                                              ) : scFailed ? (
                                                <XCircle className="w-3.5 h-3.5 text-[var(--color-text)] shrink-0" />
                                              ) : null}

                                              <div className="min-w-0 flex-1">
                                                <div className="text-xs font-medium text-[var(--color-text)] break-words">
                                                  {sc.title ||
                                                    sc.name ||
                                                    `Scenario #${sIdx + 1}`}
                                                </div>
                                                <div className="flex flex-wrap items-center gap-1.5 mt-1 text-[10px] font-mono">
                                                  {caseAnnot && (
                                                    <span
                                                      title={
                                                        caseAnnot.role ===
                                                        "DUPLICATE"
                                                          ? `Another scenario already covers "${caseAnnot.caseLabel}" — safe to remove if redundant.`
                                                          : caseAnnot.role ===
                                                              "OPTIONAL_EXTRA"
                                                            ? `Supplementary scenario outside the endpoint's required Cases (${epCaseCov.totalRequired}).`
                                                            : `Assigned to cover required case "${caseAnnot.caseLabel}".`
                                                      }
                                                      className={`px-1.5 py-0.2 rounded border font-medium ${
                                                        caseAnnot.role ===
                                                        "MATCHED_PASS"
                                                          ? "border-[var(--color-border)] bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)]"
                                                          : caseAnnot.role ===
                                                              "MATCHED_FAIL"
                                                            ? "border-rose-500/30 bg-rose-500/10 text-rose-300"
                                                            : caseAnnot.role ===
                                                                "MATCHED_PENDING"
                                                              ? "border-[var(--color-border)] bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)]"
                                                              : caseAnnot.role ===
                                                                  "DUPLICATE"
                                                                ? "border-[var(--color-border)] bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)]"
                                                                : "border-dashed border-[var(--color-border)] bg-transparent text-[var(--color-text-muted)]"
                                                      }`}
                                                    >
                                                      {caseAnnot.role ===
                                                      "MATCHED_PASS"
                                                        ? `✓ Case: ${caseAnnot.caseLabel}`
                                                        : caseAnnot.role ===
                                                            "MATCHED_FAIL"
                                                          ? `! Case: ${caseAnnot.caseLabel}`
                                                          : caseAnnot.role ===
                                                              "MATCHED_PENDING"
                                                            ? `○ Case: ${caseAnnot.caseLabel}`
                                                            : caseAnnot.role ===
                                                                "DUPLICATE"
                                                              ? `Duplicate · ${caseAnnot.caseLabel}`
                                                              : "Optional · Extra"}
                                                    </span>
                                                  )}
                                                  <span className="px-1.5 py-0.2 rounded border border-[var(--color-border)] bg-[var(--color-bg)] text-[var(--color-text-secondary)] font-medium">
                                                    {catInfo.label}
                                                  </span>
                                                  <span
                                                    className={`px-1.5 py-0.2 rounded border font-medium ${
                                                      scPassed
                                                        ? "bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)] border-[var(--color-border)]"
                                                        : scFailed
                                                          ? "bg-rose-500/[0.06] text-rose-300/85 border-rose-500/20"
                                                          : "bg-[var(--color-bg)] text-[var(--color-text-muted)] border-[var(--color-border)]"
                                                    }`}
                                                  >
                                                    {scPassed
                                                      ? "Executed · Pass"
                                                      : scFailed
                                                        ? "Executed · Fail"
                                                        : "Not run"}
                                                  </span>
                                                  <span className="px-1.5 py-0.2 rounded bg-[var(--color-bg)] border border-[var(--color-border)] text-[var(--color-text-muted)]">
                                                    {sc.userEdited
                                                      ? "Edited"
                                                      : sc.origin ===
                                                            "AI_GENERATED" ||
                                                          sc.origin === "AI"
                                                        ? "AI"
                                                        : sc.origin || "AI"}
                                                  </span>
                                                  {(sc.expectedStatus ||
                                                    (Array.isArray(
                                                      sc.expectedStatuses,
                                                    ) &&
                                                      sc.expectedStatuses
                                                        .length > 0)) && (
                                                    <span className="tabular-nums">
                                                      Expected{" "}
                                                      <strong className="text-[var(--color-text-secondary)]">
                                                        {Array.isArray(
                                                          sc.expectedStatuses,
                                                        ) &&
                                                        sc.expectedStatuses
                                                          .length > 1
                                                          ? sc.expectedStatuses.join(
                                                              "/",
                                                            )
                                                          : sc.expectedStatus}
                                                      </strong>
                                                    </span>
                                                  )}
                                                  {sc.actualStatus && (
                                                    <span
                                                      className={`tabular-nums ${
                                                        (
                                                          Array.isArray(
                                                            sc.expectedStatuses,
                                                          ) &&
                                                          sc.expectedStatuses
                                                            .length > 0
                                                            ? sc.expectedStatuses
                                                                .map(Number)
                                                                .includes(
                                                                  Number(
                                                                    sc.actualStatus,
                                                                  ),
                                                                )
                                                            : Number(
                                                                sc.actualStatus,
                                                              ) ===
                                                              Number(
                                                                sc.expectedStatus,
                                                              )
                                                        )
                                                          ? "text-emerald-400"
                                                          : "text-rose-300/85 font-medium"
                                                      }`}
                                                    >
                                                      Actual {sc.actualStatus}
                                                    </span>
                                                  )}
                                                  {sc.duration !== undefined &&
                                                    sc.duration !== null && (
                                                      <span className="tabular-nums">
                                                        {sc.duration}ms
                                                      </span>
                                                    )}
                                                  {scFailed &&
                                                    sc.failureLayer && (
                                                      <span className="px-1.5 py-0.2 rounded bg-rose-500/10 border border-rose-500/25 text-rose-400 font-semibold">
                                                        {sc.failureLayer}
                                                      </span>
                                                    )}
                                                </div>
                                              </div>
                                            </div>

                                            {/* Quiet Ghost Scenario Actions */}
                                            <div className="flex items-center gap-1 shrink-0">
                                              {scFailed && onAIFixScenario && (
                                                <button
                                                  type="button"
                                                  onClick={() =>
                                                    onAIFixScenario(sc, ep)
                                                  }
                                                  disabled={isRunning}
                                                  title="Load failed test & endpoint context into AI Assistant"
                                                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-[var(--color-border)] bg-[var(--color-surface-secondary)] hover:bg-[var(--color-surface-muted)] text-[var(--color-text-secondary)] hover:text-[var(--color-text)] text-[11px] font-medium transition-colors cursor-pointer"
                                                >
                                                  <Wrench className="w-2.5 h-2.5" />
                                                  <span>AI Fix</span>
                                                </button>
                                              )}

                                              {onOpenEditScenario && (
                                                <button
                                                  type="button"
                                                  onClick={() =>
                                                    onOpenEditScenario(sc, ep)
                                                  }
                                                  title={
                                                    canMutate
                                                      ? "Edit scenario code in Monaco Editor"
                                                      : "Inspect scenario code in Monaco Editor"
                                                  }
                                                  className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium text-[var(--color-text-secondary)] hover:text-[var(--color-text)] hover:bg-[var(--color-surface-secondary)] transition-colors cursor-pointer"
                                                >
                                                  <Edit3 className="w-2.5 h-2.5 text-[var(--color-primary)]" />
                                                  <span>
                                                    {canMutate
                                                      ? "Edit"
                                                      : "Editor"}
                                                  </span>
                                                </button>
                                              )}

                                              <button
                                                type="button"
                                                onClick={() =>
                                                  setExpandedScenarioCodeKey(
                                                    isCodeOpen ? null : scKey,
                                                  )
                                                }
                                                className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium transition-colors cursor-pointer ${
                                                  isCodeOpen
                                                    ? "bg-[var(--color-surface-muted)] text-[var(--color-text)]"
                                                    : "text-[var(--color-text-secondary)] hover:text-[var(--color-text)] hover:bg-[var(--color-surface-secondary)]"
                                                }`}
                                              >
                                                <Code2 className="w-2.5 h-2.5" />
                                                <span>
                                                  {isCodeOpen ? "Hide" : "Code"}
                                                </span>
                                              </button>

                                              {canDelete && (
                                                <button
                                                  type="button"
                                                  onClick={() =>
                                                    setPendingDelete({
                                                      kind: "single",
                                                      sc,
                                                    })
                                                  }
                                                  title="Delete this scenario"
                                                  className="p-1 rounded text-[var(--color-text-muted)] hover:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer"
                                                >
                                                  <Trash2 className="w-3.5 h-3.5" />
                                                </button>
                                              )}
                                            </div>
                                          </div>

                                          {/* Inline Preview & Failure Diagnostics Drawer */}
                                          {isCodeOpen && (
                                            <div className="px-3.5 pb-3 pt-2 border-t border-[var(--color-border)] bg-[var(--color-bg)] space-y-2">
                                              {(sc.failureSummary ||
                                                sc.failureDiagnostics ||
                                                sc.serverErrorMessage ||
                                                sc.executionReason ||
                                                (sc.failureMessages &&
                                                  sc.failureMessages.length >
                                                    0)) &&
                                                (() => {
                                                  const rawDiag = (
                                                    sc.failureMessages?.join(
                                                      "\n",
                                                    ) ||
                                                    sc.executionReason ||
                                                    ""
                                                  )
                                                    .replace(
                                                      /\u001b\[[0-9;?]*[ -\/]*[@-~]/g,
                                                      "",
                                                    )
                                                    .replace(/\u001b/g, "");
                                                  const diag =
                                                    sc.failureDiagnostics ||
                                                    null;
                                                  const serverErr =
                                                    sc.serverErrorMessage ||
                                                    diag?.diagnosticsDetails
                                                      ?.serverErrorMessage ||
                                                    null;
                                                  const respPreview =
                                                    sc.responseBodyPreview ||
                                                    diag?.diagnosticsDetails
                                                      ?.responseBodyPreview ||
                                                    null;
                                                  const lastLine =
                                                    diag?.lastExecutedLine ||
                                                    null;
                                                  const summaryDiag =
                                                    sc.failureSummary ||
                                                    summarizeIntegrationFailure(
                                                      sc.executionReason ||
                                                        sc.failureMessages,
                                                    );
                                                  const explanation =
                                                    diag?.explanation || null;
                                                  const primaryText =
                                                    explanation || summaryDiag;
                                                  const showSecondarySummary =
                                                    Boolean(
                                                      explanation &&
                                                      summaryDiag &&
                                                      explanation.trim() !==
                                                        summaryDiag.trim() &&
                                                      !explanation.includes(
                                                        summaryDiag,
                                                      ),
                                                    );

                                                  return (
                                                    <div className="p-2.5 rounded-md bg-rose-500/10 border border-rose-500/25 text-[11px] text-rose-200 space-y-1.5">
                                                      <div className="flex flex-wrap items-center justify-between gap-2">
                                                        <div className="flex flex-wrap items-center gap-1.5 font-semibold text-rose-400">
                                                          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                                                          <span>
                                                            Failure Diagnosis
                                                          </span>
                                                          {diag?.failureLayer && (
                                                            <span className="px-1.5 py-0.5 rounded bg-rose-500/15 border border-rose-500/30 font-mono text-[10px] font-medium text-rose-300">
                                                              {
                                                                diag.failureLayer
                                                              }
                                                            </span>
                                                          )}
                                                        </div>
                                                        {diag?.failingComponent && (
                                                          <span className="font-mono text-[10px] text-[var(--color-text-muted)] truncate max-w-[260px]">
                                                            {
                                                              diag.failingComponent
                                                            }
                                                          </span>
                                                        )}
                                                      </div>
                                                      <p className="text-xs leading-relaxed text-[var(--color-text)] m-0">
                                                        {primaryText}
                                                      </p>
                                                      {showSecondarySummary && (
                                                        <p className="text-[11px] leading-relaxed text-[var(--color-text-secondary)] m-0">
                                                          {summaryDiag}
                                                        </p>
                                                      )}
                                                      {serverErr && (
                                                        <div className="px-2 py-1 rounded bg-[var(--color-bg)] border border-rose-500/20 font-mono text-[10px] text-rose-300 break-words">
                                                          <span className="text-[var(--color-text-muted)] mr-1.5">
                                                            Server Error:
                                                          </span>
                                                          {serverErr}
                                                        </div>
                                                      )}
                                                      {lastLine?.line && (
                                                        <div className="rounded bg-[var(--color-bg)] border border-[var(--color-border)] p-2 space-y-1">
                                                          <div className="font-mono text-[10px] text-[var(--color-text-muted)]">
                                                            Last executed line:{" "}
                                                            <span className="text-[var(--color-text)] tabular-nums">
                                                              {lastLine.filePath
                                                                ? `${lastLine.filePath}:${lastLine.line}`
                                                                : `Line ${lastLine.line}`}
                                                            </span>
                                                          </div>
                                                          {lastLine.codeSnippet && (
                                                            <pre className="m-0 font-mono text-[10px] text-[var(--color-text-secondary)] whitespace-pre-wrap break-words">
                                                              {
                                                                lastLine.codeSnippet
                                                              }
                                                            </pre>
                                                          )}
                                                        </div>
                                                      )}
                                                      {diag?.suggestedFix && (
                                                        <p className="text-[11px] text-[var(--color-text-secondary)] m-0">
                                                          <span className="font-semibold text-[var(--color-text)]">
                                                            Suggested fix:{" "}
                                                          </span>
                                                          {diag.suggestedFix}
                                                        </p>
                                                      )}
                                                      {((rawDiag &&
                                                        rawDiag.trim() !==
                                                          primaryText.trim()) ||
                                                        respPreview) && (
                                                        <details className="pt-0.5">
                                                          <summary className="text-[10px] font-mono text-rose-300/80 hover:text-rose-200 cursor-pointer select-none">
                                                            Technical details
                                                          </summary>
                                                          {respPreview && (
                                                            <pre className="mt-1 p-2 rounded bg-[var(--color-bg)] border border-[var(--color-border)] whitespace-pre-wrap break-words font-mono text-[10px] text-rose-300/90 max-h-28 overflow-y-auto custom-scrollbar">
                                                              {`Response body: ${respPreview}`}
                                                            </pre>
                                                          )}
                                                          {rawDiag && (
                                                            <pre className="mt-1 p-2 rounded bg-[var(--color-bg)] border border-[var(--color-border)] whitespace-pre-wrap break-words font-mono text-[10px] text-[var(--color-text-muted)] max-h-40 overflow-y-auto custom-scrollbar">
                                                              {rawDiag}
                                                            </pre>
                                                          )}
                                                        </details>
                                                      )}
                                                    </div>
                                                  );
                                                })()}

                                              {sc.code ? (
                                                <div className="rounded border border-[var(--color-border)] overflow-hidden">
                                                  <div className="px-3 py-1.5 bg-[var(--color-surface-secondary)] border-b border-[var(--color-border)] flex items-center justify-between text-[10px] font-mono text-[var(--color-text-muted)]">
                                                    <span>
                                                      {sc.filePath ||
                                                        "integration.test.js"}
                                                    </span>
                                                    <button
                                                      type="button"
                                                      onClick={() =>
                                                        handleCopyCode(
                                                          scKey,
                                                          sc.code,
                                                        )
                                                      }
                                                      className="inline-flex items-center gap-1 hover:text-[var(--color-text)] cursor-pointer"
                                                    >
                                                      {copiedKey === scKey ? (
                                                        <>
                                                          <Check className="w-3 h-3 text-emerald-400" />
                                                          <span className="text-emerald-400">
                                                            Copied
                                                          </span>
                                                        </>
                                                      ) : (
                                                        <>
                                                          <Copy className="w-3 h-3" />
                                                          <span>Copy</span>
                                                        </>
                                                      )}
                                                    </button>
                                                  </div>
                                                  <pre className="p-3 text-[11px] font-mono text-[var(--color-text)] overflow-x-auto max-h-64">
                                                    {sc.code}
                                                  </pre>
                                                </div>
                                              ) : (
                                                <div className="flex items-center justify-between gap-3 text-[11px] font-mono text-[var(--color-text-muted)] py-2">
                                                  <span>
                                                    No inline snippet available
                                                    for this scenario.
                                                  </span>
                                                  {onOpenEditScenario && (
                                                    <button
                                                      type="button"
                                                      onClick={() =>
                                                        onOpenEditScenario(
                                                          sc,
                                                          ep,
                                                        )
                                                      }
                                                      className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[var(--color-surface-secondary)] hover:bg-[var(--color-surface-hover)] text-[var(--color-text)] border border-[var(--color-border)] text-[11px] font-sans font-medium cursor-pointer shrink-0"
                                                    >
                                                      <Edit3 className="w-3 h-3 text-[var(--color-primary)]" />
                                                      <span>
                                                        Open in Editor
                                                      </span>
                                                    </button>
                                                  )}
                                                </div>
                                              )}
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })}
                                  </div>
                                ) : (
                                  <div className="p-5 rounded-md border border-dashed border-[var(--color-border)] bg-[var(--color-surface)] flex flex-col sm:flex-row items-center justify-between gap-4">
                                    <div>
                                      <div className="text-xs font-semibold text-[var(--color-text)]">
                                        Uncovered API Endpoint (0 Scenarios)
                                      </div>
                                      <div className="text-[11px] text-[var(--color-text-muted)] mt-0.5">
                                        Generate a complete 5-layer test suite
                                        (Happy Path, Validation 400, Auth
                                        401/403, Not Found 404, Edge Cases) or
                                        write a custom scenario.
                                      </div>
                                    </div>
                                    <div className="flex items-center gap-2 shrink-0">
                                      {onOpenAddScenario && (
                                        <button
                                          type="button"
                                          onClick={() => onOpenAddScenario(ep)}
                                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium bg-[var(--color-bg)] hover:bg-[var(--color-surface-hover)] text-[var(--color-text)] border border-[var(--color-border)] transition-colors cursor-pointer"
                                        >
                                          <Plus className="w-3.5 h-3.5" />
                                          <span>Add Custom Scenario</span>
                                        </button>
                                      )}
                                    </div>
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

        {/* Unmapped / General Scenarios Section (if any exist) */}
        {unmappedScenarios.length > 0 && (
          <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-secondary)]/50 p-4 space-y-2">
            <div className="flex items-center justify-between">
              <label className="inline-flex items-center gap-2.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  aria-label="Select all additional suite scenarios"
                  checked={selectedEndpointKeys.has(UNMAPPED_PARENT_KEY)}
                  onChange={() => toggleSelectEndpoint(UNMAPPED_PARENT_KEY)}
                  className="rounded border-[var(--color-border)] bg-[var(--color-bg)] accent-[var(--color-text)] cursor-pointer"
                />
                <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--color-text-secondary)]">
                  Additional Suite Scenarios ({unmappedScenarios.length})
                </span>
              </label>
            </div>
            <div className="space-y-1.5">
              {unmappedScenarios.map((sc, idx) => {
                const unmappedKey = `unmapped-${sc.scenarioId || idx}`;
                const scIdentityKey = getScenarioIdentityKey(
                  sc,
                  UNMAPPED_PARENT_KEY,
                );
                const isScSelected =
                  selectedEndpointKeys.has(UNMAPPED_PARENT_KEY) ||
                  selectedScenarioKeys.has(scIdentityKey);
                const scStatusUpper = String(sc.status || "").toUpperCase();
                const isPassed =
                  scStatusUpper === "PASSED" || scStatusUpper === "PASS";
                const isFailed =
                  scStatusUpper === "FAILED" || scStatusUpper === "FAIL";
                return (
                  <div
                    key={unmappedKey}
                    className={`px-3 py-2 rounded-md border border-[var(--color-border)] flex items-center justify-between gap-3 text-xs transition-colors duration-150 ${
                      isScSelected
                        ? "bg-[var(--color-surface)]"
                        : "bg-[var(--color-bg)]/60"
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <input
                        type="checkbox"
                        aria-label={`Select scenario ${sc.title}`}
                        checked={isScSelected}
                        onChange={() =>
                          toggleSelectScenario(
                            scIdentityKey,
                            UNMAPPED_PARENT_KEY,
                          )
                        }
                        className="rounded border-[var(--color-border)] bg-[var(--color-bg)] accent-[var(--color-text)] cursor-pointer shrink-0"
                      />
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-bold border shrink-0 ${
                          METHOD_STYLES[(sc.method || "GET").toUpperCase()] ||
                          METHOD_STYLES.DEFAULT
                        }`}
                      >
                        {(sc.method || "GET").toUpperCase()}
                      </span>
                      <span className="font-mono text-[11px] text-[var(--color-text-secondary)] shrink-0">
                        {sc.path || "/"}
                      </span>
                      <span className="text-[var(--color-text)] truncate">
                        {sc.title}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {isPassed && (
                        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-400">
                          <CheckCircle2 className="w-3 h-3" />
                          <span>Passed</span>
                        </span>
                      )}
                      {isFailed && (
                        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-rose-400">
                          <XCircle className="w-3 h-3" />
                          <span>Failed</span>
                        </span>
                      )}
                      {onRunScenario && (
                        <button
                          type="button"
                          onClick={() =>
                            onRunScenario(
                              {
                                method: sc.method || "GET",
                                path: sc.path || "/",
                              },
                              sc,
                            )
                          }
                          disabled={isRunning || isGenerating}
                          title="Run this scenario"
                          className="inline-flex items-center gap-1 px-2 py-1 rounded text-[10px] font-medium bg-[var(--color-bg)] hover:bg-[var(--color-surface-hover)] text-[var(--color-text-secondary)] hover:text-[var(--color-text)] border border-[var(--color-border)] transition-colors duration-150 cursor-pointer"
                        >
                          <Play className="w-2.5 h-2.5" fill="currentColor" />
                          <span>Run</span>
                        </button>
                      )}
                      {onOpenEditScenario && (
                        <button
                          type="button"
                          onClick={() =>
                            onOpenEditScenario(sc, {
                              method: sc.method || "GET",
                              path: sc.path || "/",
                            })
                          }
                          className="inline-flex items-center gap-1 px-2 py-1 rounded text-[10px] font-medium bg-[var(--color-bg)] hover:bg-[var(--color-surface-hover)] text-[var(--color-text-secondary)] hover:text-[var(--color-text)] border border-[var(--color-border)] cursor-pointer"
                        >
                          <Edit3 className="w-2.5 h-2.5" />
                          <span>Edit Code</span>
                        </button>
                      )}
                      {onDeleteScenario && (
                        <button
                          type="button"
                          onClick={() =>
                            setPendingDelete({
                              kind: "single",
                              sc,
                              isProjectOnly: !isAiGeneratedScenario(sc),
                            })
                          }
                          title={
                            isAiGeneratedScenario(sc)
                              ? "Delete this scenario"
                              : "Remove project test from draft view"
                          }
                          className="p-1 rounded text-[var(--color-text-muted)] hover:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <ConfirmDialog
          isOpen={Boolean(pendingDelete)}
          onClose={() => !isDeletingSelected && setPendingDelete(null)}
          onConfirm={async () => {
            if (!pendingDelete) return;
            if (pendingDelete.kind === "bulk" && onDeleteSelectedScenarios) {
              const items = pendingDelete.items || [];
              const keepRemaining =
                !pendingDelete.isProjectOnly &&
                Number(pendingDelete.protectedCount || 0) > 0;
              const ok = await onDeleteSelectedScenarios(items, {
                includeProjectScenarios: Boolean(pendingDelete.isProjectOnly),
              });
              setPendingDelete(null);
              if (ok !== false) {
                if (keepRemaining) {
                  const deletedKeys = new Set(
                    items.flatMap((sc) => [
                      getScenarioIdentityKey(
                        sc,
                        `${(sc.method || "GET").toUpperCase()}::${sc.path || "/"}`,
                      ),
                      getScenarioIdentityKey(sc, UNMAPPED_PARENT_KEY),
                    ]),
                  );
                  setSelectedScenarioKeys((prev) => {
                    const next = new Set(
                      Array.from(prev).filter((key) => !deletedKeys.has(key)),
                    );
                    return next;
                  });
                } else {
                  setSelectedEndpointKeys(new Set());
                  setSelectedScenarioKeys(new Set());
                }
              }
            } else if (pendingDelete.kind === "single" && onDeleteScenario) {
              onDeleteScenario(pendingDelete.sc);
              setPendingDelete(null);
            }
          }}
          title={
            pendingDelete?.kind === "bulk"
              ? pendingDelete.isProjectOnly
                ? `Remove ${pendingDelete.items?.length || 0} Project Test${pendingDelete.items?.length === 1 ? "" : "s"} from Draft`
                : `Delete ${pendingDelete.items?.length || 0} Integration Scenarios`
              : pendingDelete?.isProjectOnly
                ? "Remove Project Test from Draft"
                : "Delete Integration Scenario"
          }
          message={
            pendingDelete?.kind === "bulk"
              ? pendingDelete.isProjectOnly
                ? `Hide ${pendingDelete.items?.length || 0} existing project test${pendingDelete.items?.length === 1 ? "" : "s"} from this workspace draft? Main repository test files will NOT be modified and will reappear on Rescan.`
                : `Delete ${pendingDelete.items?.length || 0} AI-generated scenario${pendingDelete.items?.length === 1 ? "" : "s"}? Existing project tests will be kept${pendingDelete.protectedCount ? ` (${pendingDelete.protectedCount} protected scenario${pendingDelete.protectedCount === 1 ? "" : "s"} excluded)` : ""}.`
              : pendingDelete?.isProjectOnly ||
                  (pendingDelete?.sc &&
                    !isAiGeneratedScenario(pendingDelete.sc))
                ? "Hide this existing project test from the workspace draft? Main repository test files will NOT be modified and will reappear on Rescan."
                : "Delete this AI-generated integration test scenario? Existing project tests are protected."
          }
          confirmText="Delete"
          variant="danger"
          icon={Trash2}
          loading={isDeletingSelected}
        >
          {pendingDelete && (
            <div className="px-3 py-2 rounded-md bg-[var(--color-bg)] border border-[var(--color-border)] font-mono text-xs text-[var(--color-text-secondary)] break-all">
              {pendingDelete.kind === "bulk"
                ? pendingDelete.items
                    .slice(0, 3)
                    .map((item) => item.title || item.testName || item.name)
                    .join("\n") +
                  (pendingDelete.items.length > 3
                    ? `\n+${pendingDelete.items.length - 3} more...`
                    : "")
                : pendingDelete.sc?.title ||
                  pendingDelete.sc?.testName ||
                  pendingDelete.sc?.name}
            </div>
          )}
        </ConfirmDialog>
      </div>
    );
  },
);

export default IntegrationRouteMatrixTable;

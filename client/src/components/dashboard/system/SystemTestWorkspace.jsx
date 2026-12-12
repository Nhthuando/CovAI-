import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { io } from "socket.io-client";
import {
  BarChart3,
  Clock,
  Eye,
  FileCheck,
  FilePlus2,
  Loader2,
  Monitor,
  Play,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
} from "lucide-react";
import { TEST_UI } from "../shared/testingUiTokens.js";
import { computeFourMetricAveragePct } from "../../../../../shared/coverageAverage.js";
import {
  cancelJobApi,
  getJobDetailApi,
  getProjectJobsApi,
} from "../../../services/job.service.js";
import { useProjectAccess } from "../../../hooks/useProjectAccess";
import { useChatTestContext } from "../../../hooks/useChatTestContext";
import useSystemTestWorkspace from "../../../hooks/useSystemTestWorkspace.js";
import { invalidateProjectTree } from "../../../hooks/useCoverageQuery.js";
import { queryClient } from "../../../lib/queryClient.js";
import {
  attachSocketAuthRecovery,
  getAccessToken,
  socketAuth,
} from "../../../lib/authSession.js";
import {
  getSystemTestFrameworks,
  getSystemTestScenarios,
  getSystemTestSummary,
  getSystemTestPlans,
  runSystemTest,
  systemEvidenceRequest,
  getSystemGenerationStatus,
  fillMissingSystemTests,
  cancelSystemGeneration,
  addSystemTestCaseApi,
  updateSystemTestCaseApi,
  deleteSystemTestCaseApi,
  aiFixSystemTestCaseApi,
} from "../../../services/systemTest.service.js";
import {
  loadStagedOps,
  saveStagedOps,
  stageAddOp,
  stageUpdateOp,
  stageDeleteOp,
  countStagedOps,
  matchesStagedTarget,
  extractBlockTitle,
  loadHiddenProjectTests,
  saveHiddenProjectTests,
  hideProjectTestEntries,
} from "../../../lib/stagedScenarioOps.js";
import { openFloatingJobQueue } from "../../../lib/floatingJobQueuePrefs.js";
import {
  SYSTEM_TEST_RUN_BUTTON_TITLE,
  formatSystemTestRunButtonLabel,
  extractPolledJobPayload,
} from "./systemTestRunButton.js";
import SystemSpecMatrixTable from "./SystemSpecMatrixTable.jsx";
import SystemTestLiveRun from "./SystemTestLiveRun.jsx";
import SystemReportEmbed from "./SystemReportEmbed.jsx";
import SystemTestCaseEditorModal from "./SystemTestCaseEditorModal.jsx";
import SystemTestGeneratorModal from "./SystemTestGeneratorModal.jsx";
import SystemKpiCards from "./SystemKpiCards.jsx";
import SystemNoticeSlot, { SystemNoticeToast } from "./SystemNoticeSlot.jsx";
import SystemTestBreakpointModal from "./SystemTestBreakpointModal.jsx";
import SystemTestSetupDialog from "./SystemTestSetupDialog.jsx";
import {
  getMissingSystemEnvVariables,
  shouldPromptSetupBeforeRun,
} from "./systemSetupPreflight.js";
import SystemTestReportView from "./SystemTestReportView.jsx";
import SystemTestVersionHistory from "./SystemTestVersionHistory.jsx";
import ProjectFrameworkBadge from "../shared/ProjectFrameworkBadge.jsx";
import { systemTestEntryState } from "./systemTestEntryModel.js";
import { getSystemGroupCaseCoverage } from "./systemCaseCoverage.js";
import { canApplySystemDraftRun } from "../../../../../shared/systemCaseCoverage.js";
import ConfirmDialog from "../../common/ConfirmDialog.jsx";

const SOCKET_URL = import.meta.env.VITE_SOCKET_URL || "http://localhost:5000";
const LIVE_RUN_SPEED_KEY = "covai.liveRun.speed";
const NO_RUNNABLE_TESTS =
  "No executable test scenarios found yet. Add or generate tests first.";

function normalizeSystemOrigin(origin = "", filePath = "") {
  const upper = String(origin || "").toUpperCase();
  if (
    upper === "AI" ||
    upper === "AI_GENERATED" ||
    upper === "AI_DRAFT" ||
    /(?:^|\/)covai-[^/]+\.(?:spec|cy)\./i.test(String(filePath || ""))
  ) {
    return "AI";
  }
  return "PROJECT_EXISTING";
}

function getFrameworkSpecFiles(discovery, framework) {
  return (discovery?.frameworks || [])
    .filter(
      (entry) =>
        !framework ||
        !entry.name ||
        entry.name.toLowerCase().includes(framework),
    )
    .flatMap((entry) => entry.testFiles || entry.files || []);
}

function normalizeSpecPath(filePath = "") {
  return String(filePath || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/^(?:.*\/)?(?:\.covai-temp|storage)\/[^/]+\//i, "")
    .trim();
}

function extractDraftTitlesFromCode(code = "") {
  const titles = [];
  const regex =
    /(?:^|\s)(?:test|it)(?:\.(?:only|skip|fixme))?\s*\(\s*(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/gm;
  let match;
  while ((match = regex.exec(String(code || ""))) !== null) {
    if (match[2]) titles.push(match[2]);
  }
  return titles;
}

export default function SystemTestWorkspace({
  onChatContextChange,
  snapshotId,
  projectId,
  focusScenario,
  onOpenFile,
}) {
  const projectAccess = useProjectAccess(projectId);

  const [activeFramework, setActiveFramework] = useState("playwright");
  // System Test runs Full Stack against the real frontend + backend server.
  const executionMode = "full";
  const [headedMode, setHeadedMode] = useState(false);
  const [watchMode, setWatchMode] = useState(() => {
    try {
      return localStorage.getItem(LIVE_RUN_SPEED_KEY) === "watch";
    } catch {
      return false;
    }
  });
  const handleWatchModeChange = useCallback((nextValue) => {
    const resolved = Boolean(nextValue);
    setWatchMode(resolved);
    try {
      localStorage.setItem(LIVE_RUN_SPEED_KEY, resolved ? "watch" : "fast");
    } catch {
      // Keep mode in component state when storage is unavailable
    }
  }, []);
  const [activeTab, setActiveTab] = useState("matrix"); // 'matrix' | 'live' | 'report'
  const [showPrintableReport, setShowPrintableReport] = useState(false);

  const [frameworksData, setFrameworksData] = useState(null);
  const [discoveryError, setDiscoveryError] = useState(null);
  const [snapshotPreparing, setSnapshotPreparing] = useState(false);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [pendingConfirmAction, setPendingConfirmAction] = useState(null);

  const [summaryData, setSummaryData] = useState(null);
  const [executedTestFiles, setExecutedTestFiles] = useState([]);
  const [catalogData, setCatalogData] = useState(null);
  const [featuresData, setFeaturesData] = useState(null);
  const [latestDraft, setLatestDraft] = useState(null);
  const [testPlans, setTestPlans] = useState([]);
  const [setupReport, setSetupReport] = useState(null);

  const [activeJobId, setActiveJobId] = useState(null);
  const [activeAssessmentId, setActiveAssessmentId] = useState(null);
  const [completedJob, setCompletedJob] = useState(null);
  const [runningTests, setRunningTests] = useState(false);
  const [runningTarget, setRunningTarget] = useState(null);
  const [jobProgress, setJobProgress] = useState(null);
  const [selectedMatrixScope, setSelectedMatrixScope] = useState({
    files: [],
    titles: [],
  });
  const [activePlannedScenarios, setActivePlannedScenarios] = useState([]);

  const [syncingCatalog, setSyncingCatalog] = useState(false);
  const [applyingDraft, setApplyingDraft] = useState(false);
  const [fillingDraft, setFillingDraft] = useState(false);
  const [fixingTarget, setFixingTarget] = useState(null);
  const [deletingTarget] = useState(null);
  const [prevSnapshotId, setPrevSnapshotId] = useState(snapshotId);
  const [pendingSystemOps, setPendingSystemOps] = useState(() =>
    loadStagedOps("system", snapshotId),
  );
  const [hiddenSystemTests, setHiddenSystemTests] = useState(() =>
    loadHiddenProjectTests("system", snapshotId),
  );
  const [isApplyingPending, setIsApplyingPending] = useState(false);

  if (prevSnapshotId !== snapshotId) {
    setPrevSnapshotId(snapshotId);
    setPendingSystemOps(loadStagedOps("system", snapshotId));
    setHiddenSystemTests(loadHiddenProjectTests("system", snapshotId));
  }

  useEffect(() => {
    saveStagedOps("system", snapshotId, pendingSystemOps);
  }, [snapshotId, pendingSystemOps]);

  useEffect(() => {
    saveHiddenProjectTests("system", snapshotId, hiddenSystemTests);
  }, [snapshotId, hiddenSystemTests]);

  const pendingOpsCount = countStagedOps(pendingSystemOps);

  const [setupOpen, setSetupOpen] = useState(false);
  const [pendingRunSetupActive, setPendingRunSetupActive] = useState(false);
  const [focusServiceId, setFocusServiceId] = useState();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [generatorView, setGeneratorView] = useState(null);
  const [generatorInitialRoutes, setGeneratorInitialRoutes] = useState([]);
  const [generationTask, setGenerationTask] = useState();
  const [dismissedGenerationId, setDismissedGenerationId] = useState(null);
  const generationRunning = ["QUEUED", "RUNNING"].includes(
    generationTask?.state,
  );
  const runningGenerationId = generationRunning ? generationTask.id : null;
  const [inspectedScenario, setInspectedScenario] = useState(null);
  const [editorModal, setEditorModal] = useState({
    open: false,
    mode: "edit",
    defaultTestFile: "",
    scenario: null,
  });

  const activeJobRef = useRef(null);
  const activeRunWatchRef = useRef(false);
  const [activeRunWatch, setActiveRunWatch] = useState(false);
  const [watchRecording, setWatchRecording] = useState({
    runKey: null,
    jobId: null,
    assessmentId: null,
    startedAtMs: null,
    frames: [],
    events: [],
  });
  const matrixRef = useRef(null);
  const frameworkDiscoveryRef = useRef(null);
  const runRequestRef = useRef(false);
  const handleRunTestsRef = useRef(null);
  const pendingRunRef = useRef(null);
  const cancelGenerationRef = useRef(null);
  const applyJobUpdateRef = useRef(null);

  const workspace = useSystemTestWorkspace({
    snapshotId,
    runner: activeFramework,
    executionMode,
    refreshKey,
  });

  const refreshData = useCallback(() => {
    if (snapshotId) {
      queryClient.removeQueries({ queryKey: ["systemWorkspace", snapshotId] });
      queryClient.invalidateQueries({
        queryKey: ["unifiedDashboard", snapshotId],
      });
    }
    queryClient.invalidateQueries({ queryKey: ["unifiedDashboard"] });
    queryClient.invalidateQueries({ queryKey: ["projectsPortfolio"] });
    queryClient.invalidateQueries({ queryKey: ["projects"] });
    if (projectId && snapshotId) {
      queryClient.removeQueries({
        queryKey: ["systemFrameworks", projectId, snapshotId],
      });
    }
    setLoading(true);
    setRefreshKey((k) => k + 1);
  }, [snapshotId, projectId]);

  // The parent keys this workspace by snapshot, so generation state starts fresh per snapshot.
  useEffect(() => {
    if (!snapshotId) return;

    const controller = new AbortController();
    getSystemGenerationStatus(snapshotId, controller.signal)
      .then((task) => {
        if (controller.signal.aborted) return;
        setGenerationTask((previous) =>
          previous === undefined ? task : previous,
        );
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          console.warn(
            "[SystemTest] Generation status unavailable:",
            error.message,
          );
        }
      });
    return () => controller.abort();
  }, [snapshotId]);

  useEffect(() => {
    if (!snapshotId || !runningGenerationId) return;
    let active = true;
    let canceling = false;
    let request = null;

    async function refreshStatus() {
      request?.abort();
      const controller = new AbortController();
      request = controller;
      try {
        const task = await getSystemGenerationStatus(
          snapshotId,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        setGenerationTask(task);
        if (task?.id === runningGenerationId && task.state === "SUCCEEDED") {
          const generatedCount = Number(task.scenarioCount || 0);
          setNotice(
            generatedCount > 0
              ? `Generated ${generatedCount} system test scenario${generatedCount === 1 ? "" : "s"} in the list below.`
              : "System test generation complete.",
          );
          if (projectId) invalidateProjectTree(projectId, snapshotId);
          window.dispatchEvent(new CustomEvent("covai:ai-usage-updated"));
          if (task.applied) {
            setDismissedGenerationId(task.id);
            setLatestDraft(null);
            setNotice(
              `Generated and applied ${task.scenarioCount || ""} system tests. Select tests and click Run when ready.`,
            );
            refreshData();
          } else {
            refreshData();
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          console.warn(
            "[SystemTest] Generation status unavailable:",
            error.message,
          );
        }
      } finally {
        if (request === controller) request = null;
      }
    }

    const timer = setInterval(() => {
      if (!request && !canceling) void refreshStatus();
    }, 2000);

    cancelGenerationRef.current = async () => {
      if (canceling) return;
      canceling = true;
      request?.abort();
      try {
        await cancelSystemGeneration(snapshotId);
        if (active) await refreshStatus();
      } catch (error) {
        if (active) {
          setError(
            error.response?.data?.message ||
              error.message ||
              "Could not cancel generation.",
          );
        }
      } finally {
        canceling = false;
      }
    };

    return () => {
      active = false;
      request?.abort();
      clearInterval(timer);
      cancelGenerationRef.current = null;
    };
  }, [snapshotId, runningGenerationId, projectId, refreshData]);

  function openGenerator(options = {}) {
    if (generationRunning) return;
    if (typeof options === "string") {
      setGeneratorInitialRoutes([]);
      setGeneratorView(options);
      return;
    }
    const nextView = options?.initialView || "latest";
    const nextRoutes = Array.isArray(options?.initialRoutes)
      ? options.initialRoutes.filter(Boolean)
      : [];
    setGeneratorInitialRoutes(nextRoutes);
    setGeneratorView(nextView);
  }

  function openExternalSetup(serviceId) {
    setFocusServiceId(serviceId);
    setSetupOpen(true);
  }

  // Restore any queued/running System Test job after refresh (strictly System-scoped jobs only)
  useEffect(() => {
    let ignore = false;
    if (!snapshotId) return;
    systemEvidenceRequest(snapshotId, "assessments")
      .then(async (record) => {
        if (ignore) return;
        if (record?.jobId && ["QUEUED", "RUNNING"].includes(record.status)) {
          const resumedWatch = Boolean(record?.reportJson?.input?.watch);
          activeJobRef.current = record.jobId;
          activeRunWatchRef.current = resumedWatch;
          setActiveRunWatch(resumedWatch);
          setActiveJobId(record.jobId);
          if (record.id) setActiveAssessmentId(record.id);
          setRunningTests(true);
          setJobProgress({
            progress: 5,
            stage: "Resuming status",
            message: "Checking the existing system test job...",
          });
          return;
        }
        if (!projectId) return;
        const res = await getProjectJobsApi(projectId, { limit: 15 }).catch(
          () => null,
        );
        if (ignore) return;
        const jobs = res?.data?.jobs || res?.jobs || [];
        const runningSystemJob = jobs.find(
          (j) =>
            j.snapshotId === snapshotId &&
            ["QUEUED", "RUNNING"].includes(j.status) &&
            [
              "SYSTEM_TEST_ANALYSIS",
              "CYPRESS_SYSTEM_TEST",
              "PLAYWRIGHT_SYSTEM_TEST",
              "CYPRESS_SYSTEM_COVERAGE",
              "PLAYWRIGHT_SYSTEM_COVERAGE",
            ].includes(j.type),
        );
        if (runningSystemJob) {
          let resumedWatch = false;
          try {
            const parsedPayload = runningSystemJob.payloadJson
              ? JSON.parse(runningSystemJob.payloadJson)
              : null;
            resumedWatch = Boolean(parsedPayload?.watch);
          } catch {
            resumedWatch = false;
          }
          activeJobRef.current = runningSystemJob.id;
          activeRunWatchRef.current = resumedWatch;
          setActiveRunWatch(resumedWatch);
          setActiveJobId(runningSystemJob.id);
          setRunningTests(true);
          setJobProgress({
            progress:
              typeof runningSystemJob.progress === "number"
                ? runningSystemJob.progress
                : 5,
            stage: "Resuming status",
            message: "Checking the existing system test job...",
          });
        }
      })
      .catch(() => {
        /* Evidence endpoint optional */
      });
    return () => {
      ignore = true;
    };
  }, [snapshotId, projectId]);

  // System screen discovery is a PARSE_COVERAGE background job, separate from
  // executing browser tests. Keep the shell visible and refresh the catalog
  // only when this discovery job transitions from running to success.
  const systemDiscoveryStatusRef = useRef(null);
  useEffect(() => {
    let ignore = false;
    let timer;

    if (!projectId || !snapshotId) return undefined;

    const pollDiscovery = async () => {
      try {
        const response = await getProjectJobsApi(projectId, { limit: 100 });
        const jobs = response?.data?.jobs || response?.jobs || [];
        const discoveryJob = jobs.find((job) => {
          if (job.snapshotId !== snapshotId || job.type !== "PARSE_COVERAGE") {
            return false;
          }
          return String(job.mode || "").toUpperCase() === "SYSTEM_SCAN_SCREENS";
        });
        const status = String(discoveryJob?.status || "").toUpperCase();
        const previousStatus = systemDiscoveryStatusRef.current;

        if (status === "QUEUED" || status === "RUNNING") {
          systemDiscoveryStatusRef.current = status;
          if (!ignore) setSyncingCatalog(true);
          timer = setTimeout(pollDiscovery, 2500);
          return;
        }

        if (
          status === "SUCCESS" &&
          ["QUEUED", "RUNNING"].includes(previousStatus)
        ) {
          systemDiscoveryStatusRef.current = status;
          if (!ignore) {
            setSyncingCatalog(false);
            refreshData();
          }
          return;
        }

        if (
          ["FAILED", "CANCELED", "CANCELLED"].includes(status) &&
          ["QUEUED", "RUNNING"].includes(previousStatus)
        ) {
          systemDiscoveryStatusRef.current = status;
          if (!ignore) {
            setSyncingCatalog(false);
            setError(
              discoveryJob.errorMessage || "System screen discovery failed.",
            );
          }
        }
      } catch (error) {
        console.warn(
          "[SystemTestWorkspace] Failed to poll screen discovery:",
          error,
        );
      }
    };

    pollDiscovery();
    return () => {
      ignore = true;
      clearTimeout(timer);
    };
  }, [projectId, snapshotId, refreshData]);

  // Discover Playwright / Cypress frameworks & spec files
  useEffect(() => {
    let ignore = false;
    let retryTimer;
    if (!projectId || !snapshotId) return;

    const frameworksQueryKey = ["systemFrameworks", projectId, snapshotId];
    const cachedFrameworksState = queryClient.getQueryState(frameworksQueryKey);
    const cachedFrameworks =
      cachedFrameworksState && !cachedFrameworksState.isInvalidated
        ? cachedFrameworksState.data
        : null;
    const frameworkRequest = cachedFrameworks
      ? Promise.resolve(cachedFrameworks)
      : getSystemTestFrameworks(projectId, snapshotId);

    showCached
      .then(() => getSystemTestFrameworks(projectId, snapshotId))
      .then((response) => {
        if (ignore) return;
        queryClient.setQueryData(
          ["systemFrameworks", projectId, snapshotId],
          response,
        );
        setSnapshotPreparing(false);
        setFrameworksData(response?.data || null);
        setDiscoveryError(null);
        const list = response?.data?.frameworks || [];
        const discoveryKey = `${projectId}:${snapshotId}`;
        if (frameworkDiscoveryRef.current !== discoveryKey) {
          frameworkDiscoveryRef.current = discoveryKey;
          const recFw = response?.data?.recommendedFramework;
          if (recFw === "cypress" || recFw === "playwright") {
            setActiveFramework(recFw);
          } else if (
            list.some((f) => f.name?.toLowerCase().includes("cypress")) &&
            !list.some((f) => f.name?.toLowerCase().includes("playwright"))
          ) {
            setActiveFramework("cypress");
          }
        }
      })
      .catch((err) => {
        if (ignore) return;
        const message =
          err.response?.data?.message ||
          err.message ||
          "Could not check system test files.";
        if (err.response?.status === 409 && /not ready/i.test(message)) {
          setSnapshotPreparing(true);
          retryTimer = setTimeout(() => setRefreshKey((v) => v + 1), 3000);
          return;
        }
        setSnapshotPreparing(false);
        setDiscoveryError(message);
      });

    return () => {
      ignore = true;
      clearTimeout(retryTimer);
    };
  }, [projectId, snapshotId, refreshKey]);

  // Load Summary + Executed Scenarios + Catalog + Features + Latest Draft + Setup Preflight
  useEffect(() => {
    let ignore = false;
    async function loadAll() {
      if (!snapshotId) {
        if (!ignore) setLoading(false);
        return;
      }
      try {
        const filters = { runner: activeFramework };
        const workspaceQueryKey = [
          "systemWorkspace",
          snapshotId,
          activeFramework,
        ];
        const cachedWorkspaceState =
          queryClient.getQueryState(workspaceQueryKey);
        const cachedWorkspace =
          cachedWorkspaceState && !cachedWorkspaceState.isInvalidated
            ? cachedWorkspaceState.data
            : null;
        const [sumRes, catRes, draftRes, plansRes, setupRes] = cachedWorkspace
          ? [
              cachedWorkspace.summaryResponse,
              cachedWorkspace.catalogResponse,
              cachedWorkspace.draftResponse,
              cachedWorkspace.plansResponse,
              cachedWorkspace.setupResponse,
            ]
          : await Promise.all([
              getSystemTestSummary(snapshotId, filters).catch(() => null),
              systemEvidenceRequest(snapshotId, "catalog").catch(() => null),
              systemEvidenceRequest(
                snapshotId,
                "generation-drafts/latest",
              ).catch(() => null),
              getSystemTestPlans(snapshotId).catch(() => []),
              executionMode === "full"
                ? systemEvidenceRequest(snapshotId, "setup").catch(() => null)
                : Promise.resolve(null),
            ]);
        if (ignore) return;

        const sum = sumRes?.data || null;
        // Feature discovery walks the imported source tree. It is useful for
        // setup hints but must not block the screen/spec catalog from showing.
        setFeaturesData(null);
        void systemEvidenceRequest(snapshotId, "catalog/features")
          .then((features) => {
            if (!ignore) setFeaturesData(features || null);
          })
          .catch((error) => {
            console.warn(
              "[SystemTest] Feature discovery unavailable:",
              error?.message || error,
            );
          });

        let scRes = cachedWorkspace?.scenariosResponse || null;
        if (sum?.hasRun || sum?.testRunId) {
          if (!scRes) {
            scRes = await getSystemTestScenarios(snapshotId, {
              ...filters,
            }).catch(() => null);
          }
          if (!ignore) {
            setExecutedTestFiles(scRes?.data?.testFiles || []);
          }
        } else if (!ignore) {
          setExecutedTestFiles([]);
        }

        if (
          !ignore &&
          (!cachedWorkspace || (scRes && !cachedWorkspace.scenariosResponse))
        ) {
          queryClient.setQueryData(workspaceQueryKey, {
            runner: activeFramework,
            summaryResponse: sumRes,
            scenariosResponse: scRes,
            catalogResponse: catRes,
            draftResponse: draftRes,
            plansResponse: plansRes,
            setupResponse: setupRes,
          });
        }
      } catch (err) {
        if (!ignore) {
          setError(
            err.response?.data?.message ||
              err.message ||
              "Failed to load system test data.",
          );
        }
      } finally {
        if (!ignore) setLoading(false);
      }
    }
    loadAll();
    return () => {
      ignore = true;
    };
  }, [snapshotId, activeFramework, executionMode, refreshKey]);

  // Focus external scenario click (e.g. from AI Chat or Explorer)
  const [prevFocusScenario, setPrevFocusScenario] = useState(focusScenario);
  if (prevFocusScenario !== focusScenario) {
    setPrevFocusScenario(focusScenario);
    if (focusScenario) setInspectedScenario(focusScenario);
  }

  const { selectAssessment } = workspace;

  const applyJobUpdate = useCallback(
    (payload) => {
      if (!activeJobRef.current || payload.jobId !== activeJobRef.current)
        return;
      const status = String(payload.status || "").toUpperCase();
      if (
        ["FAILED", "CANCELED", "CANCELLED", "SUCCESS", "COMPLETED"].includes(
          status,
        )
      ) {
        activeJobRef.current = null;
        const wasWatchRun = activeRunWatchRef.current;
        activeRunWatchRef.current = false;
        setActiveRunWatch(false);
        setCompletedJob({
          jobId: payload.jobId,
          snapshotId,
          status,
          testStatus: payload.result?.testRun?.status,
        });
        setRunningTests(false);
        setRunningTarget(null);
        setJobProgress(null);
        setActiveJobId(null);

        if (status === "FAILED") {
          const msg =
            payload.errorMessage || payload.message || "Execution error";
          setError(`System test job failed: ${msg}`);
          if (
            /requires test environment configuration|SYSTEM_TEST_ENVIRONMENT_REQUIRED/i.test(
              msg,
            )
          ) {
            setSetupOpen(true);
          }
        } else if (status === "CANCELED" || status === "CANCELLED") {
          setNotice("System test job was canceled.");
        } else {
          if (activeAssessmentId) selectAssessment(activeAssessmentId);
          setNotice(
            "System test execution completed. Results synced to matrix & report.",
          );
          if (!wasWatchRun) {
            setActiveTab("report");
          }
        }
        refreshData();
        return;
      }

      setJobProgress((prev) => ({
        progress: payload.progress ?? prev?.progress ?? 0,
        stage: payload.stage || prev?.stage || "Running",
        message: payload.message || prev?.message || "Executing E2E tests...",
        executing:
          prev?.executing ||
          /\bexecuting\b/i.test(payload.stage || "") ||
          (payload.stage === "Measuring system tests" &&
            /\bexecuting\b/i.test(payload.message || "")),
      }));
    },
    [activeAssessmentId, selectAssessment, refreshData, snapshotId],
  );

  useEffect(() => {
    applyJobUpdateRef.current = applyJobUpdate;
  }, [applyJobUpdate]);

  // Poll active job details for resilience across reconnects
  useEffect(() => {
    if (!activeJobId) return;
    let ignore = false;
    let timer;
    const poll = async () => {
      try {
        const response = await getJobDetailApi(activeJobId);
        const polledJob = extractPolledJobPayload(response, activeJobId);
        if (!ignore && polledJob) {
          const stageLog = (polledJob.logs || [])
            .filter((log) => log.message?.startsWith("Assessment stage: "))
            .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0];

          applyJobUpdateRef.current?.({
            ...polledJob,
            jobId: polledJob.jobId || activeJobId,
            ...(stageLog
              ? {
                  stage: "Measuring system tests",
                  message: stageLog.message.slice("Assessment stage: ".length),
                }
              : {}),
          });
        }
      } catch {
        // Retry silently on transient poll errors while Socket.IO runs
      }
      if (!ignore && activeJobRef.current === activeJobId) {
        timer = setTimeout(poll, 2500);
      }
    };
    poll();
    return () => {
      ignore = true;
      clearTimeout(timer);
    };
  }, [activeJobId]);

  // Socket.IO live job updates
  useEffect(() => {
    if (!snapshotId) return;
    const socket = io(SOCKET_URL, { auth: socketAuth });
    attachSocketAuthRecovery(socket);

    socket.on("connect", () => {
      try {
        const token = getAccessToken();
        if (token) {
          const userId = JSON.parse(atob(token.split(".")[1]))?.userId;
          if (userId) socket.emit("subscribe_notifications", userId);
        }
      } catch {
        // Poll fallback active
      }
    });

    socket.on("job:progress", (payload) => {
      applyJobUpdateRef.current?.(payload);
    });

    return () => {
      socket.disconnect();
    };
  }, [snapshotId]);

  // Fallback sync when a system run finishes while this view was unmounted or socket events arrived via dashboard channel
  useEffect(() => {
    const onSystemRunStatus = (event) => {
      const detail = event?.detail || {};
      const pillar = String(detail.pillar || "").toLowerCase();
      const status = String(detail.status || "").toUpperCase();
      if (
        detail.snapshotId === snapshotId &&
        pillar === "system" &&
        ["SUCCESS", "COMPLETED", "FAILED", "CANCELED", "CANCELLED"].includes(
          status,
        )
      ) {
        if (detail.jobId && activeJobRef.current === detail.jobId) {
          applyJobUpdateRef.current?.(detail);
        } else if (!activeJobRef.current) {
          refreshData();
        }
      }
    };

    window.addEventListener("covai:dashboard-run-status", onSystemRunStatus);
    return () =>
      window.removeEventListener(
        "covai:dashboard-run-status",
        onSystemRunStatus,
      );
  }, [snapshotId, refreshData]);

  // Build unified Spec File / Feature groups from Executed Run + Disk Frameworks + Catalog + Unapplied Draft
  const specGroups = useMemo(() => {
    const byFile = new Map();
    const plansByFile = new Map();
    for (const { filePath, testPlan } of testPlans) {
      const normalizedPath = normalizeSpecPath(filePath);
      if (!plansByFile.has(normalizedPath))
        plansByFile.set(normalizedPath, testPlan);
    }

    const ensureGroup = (rawPath, meta = {}) => {
      const filePath = normalizeSpecPath(rawPath);
      if (!filePath) return null;
      if (!byFile.has(filePath)) {
        byFile.set(filePath, {
          key: filePath,
          filePath,
          testPlan: plansByFile.get(filePath),
          featureName: meta.featureName || "",
          routes: new Set(meta.routes || []),
          scenarioByKey: new Map(),
          hasDraft: false,
          hasDraftOnly: false,
        });
      }
      const g = byFile.get(filePath);
      if (meta.featureName && !g.featureName) g.featureName = meta.featureName;
      if (
        g.fullStackCompatible === undefined &&
        typeof meta.fullStackCompatible === "boolean"
      ) {
        g.fullStackCompatible = meta.fullStackCompatible;
      }
      for (const r of meta.routes || []) g.routes.add(r);
      return g;
    };

    const upsertScenario = (group, sc, { preferIncoming = false } = {}) => {
      const title = sc.title || sc.testName;
      if (!title) return;
      const keyTitle = title.trim().toLowerCase();
      const existing = group.scenarioByKey.get(keyTitle);
      const resolvedFile = normalizeSpecPath(sc.testFile || group.filePath);
      const resolvedOrigin = normalizeSystemOrigin(
        sc.origin || existing?.origin,
        resolvedFile || group.filePath,
      );
      if (!existing) {
        group.scenarioByKey.set(keyTitle, {
          ...sc,
          id: sc.id || `${group.filePath}::${title}`,
          title,
          testFile: resolvedFile || group.filePath,
          status: sc.status || "NOT_RUN",
          origin: resolvedOrigin,
        });
        return;
      }
      if (preferIncoming) {
        group.scenarioByKey.set(keyTitle, {
          ...existing,
          ...sc,
          id: sc.id || existing.id,
          title,
          testFile:
            resolvedFile && resolvedFile !== "unknown"
              ? resolvedFile
              : existing.testFile,
          origin: resolvedOrigin,
          code: sc.code || existing.code,
          aiTestId: sc.aiTestId || existing.aiTestId,
          stagedTemp: sc.stagedTemp ?? existing.stagedTemp,
          caseKey: sc.caseKey ?? existing.caseKey,
          planItemId: sc.planItemId ?? existing.planItemId,
          targetRoute: sc.targetRoute ?? existing.targetRoute,
          screenKey: sc.screenKey ?? existing.screenKey,
        });
      } else {
        group.scenarioByKey.set(keyTitle, {
          ...sc,
          ...existing,
          origin: normalizeSystemOrigin(
            existing.origin || sc.origin,
            existing.testFile || resolvedFile,
          ),
          featureName: existing.featureName || sc.featureName || "",
          ...(existing.caseKey !== undefined
            ? { caseKey: existing.caseKey }
            : sc.caseKey !== undefined
              ? { caseKey: sc.caseKey }
              : {}),
          ...(existing.planItemId !== undefined
            ? { planItemId: existing.planItemId }
            : sc.planItemId !== undefined
              ? { planItemId: sc.planItemId }
              : {}),
        });
      }
    };

    // 1. Seed discovered spec files from disk (User PROJECT_EXISTING + applied AI specs)
    const discoveredDiskFiles = new Set();
    for (const f of getFrameworkSpecFiles(frameworksData, activeFramework)) {
      if (typeof f === "string") {
        const g = ensureGroup(f);
        if (g) discoveredDiskFiles.add(g.filePath);
      } else {
        const g = ensureGroup(f.filePath || f.path, f);
        if (!g) continue;
        discoveredDiskFiles.add(g.filePath);
        if (Array.isArray(f.scenarios)) {
          for (const rawScenario of f.scenarios) {
            const title =
              typeof rawScenario === "string"
                ? rawScenario
                : rawScenario?.title ||
                  rawScenario?.testName ||
                  rawScenario?.name;
            if (!title) continue;
            upsertScenario(g, {
              id: `${g.filePath}::${title}`,
              title,
              testFile: g.filePath,
              status: "NOT_RUN",
              origin: normalizeSystemOrigin(rawScenario?.origin, g.filePath),
            });
          }
        }
      }
    }

<<<<<<< Updated upstream
    // 2. Seed pending generated AI tests BEFORE reconciling executed results
    // so executed draft scenarios (Pass/Fail) keep their run outcomes before Apply.
    const draftActive =
      latestDraft &&
      !latestDraft.applied &&
      !latestDraft.appliedAt &&
      ["GENERATED", "REVIEWED", "PENDING", "DRAFT"].includes(
        String(
          latestDraft.state || latestDraft.status || "DRAFT",
        ).toUpperCase(),
      );

    const draftFiles = draftActive
      ? Array.isArray(latestDraft.files) && latestDraft.files.length > 0
        ? latestDraft.files
        : latestDraft.filePath
          ? [
              {
                filePath: latestDraft.filePath,
                content: latestDraft.code || "",
                scenarios: latestDraft.scenarios || [],
              },
            ]
          : []
      : [];

    for (const df of draftFiles) {
      const normalizedDraftPath = normalizeSpecPath(df.filePath);
      const onDisk = discoveredDiskFiles.has(normalizedDraftPath);
      const g = ensureGroup(df.filePath);
      if (!g) continue;
      g.hasDraft = true;
      if (!onDisk) g.hasDraftOnly = true;
      const metaScenarios = Array.isArray(df.scenarios) ? df.scenarios : [];
      const metaByTitle = new Map();
      for (const s of metaScenarios) {
        const key = String(s?.title || s?.name || "")
          .trim()
          .toLowerCase();
        if (key && !metaByTitle.has(key)) metaByTitle.set(key, s);
      }
      const codeTitles = extractDraftTitlesFromCode(df.content || "");
      const mergedDraftScenarios = [];
      const seenDraftKeys = new Set();
      for (const title of codeTitles) {
        const key = String(title || "")
          .trim()
          .toLowerCase();
        if (!key || seenDraftKeys.has(key)) continue;
        seenDraftKeys.add(key);
        const meta = metaByTitle.get(key) || {};
        mergedDraftScenarios.push({ ...meta, title });
      }
      for (const meta of metaScenarios) {
        const title = meta?.title || meta?.name;
        const key = String(title || "")
          .trim()
          .toLowerCase();
        if (!key || seenDraftKeys.has(key)) continue;
        seenDraftKeys.add(key);
        mergedDraftScenarios.push({ ...meta, title });
      }
      for (const scenario of mergedDraftScenarios) {
        const t = scenario.title || scenario.name;
        if (!t) continue;
        upsertScenario(g, {
          id: `ai::${g.filePath}::${t}`,
          aiTestId: latestDraft.aiTestId || null,
          title: t,
          testFile: g.filePath,
          code: df.content || "",
          status: "NOT_RUN",
          origin: "AI",
          ...(scenario.caseKey !== undefined && { caseKey: scenario.caseKey }),
          ...(scenario.planItemId !== undefined && {
            planItemId: scenario.planItemId,
          }),
          ...(scenario.targetRoute !== undefined && {
            targetRoute: scenario.targetRoute,
          }),
          ...(scenario.screenKey !== undefined && {
            screenKey: scenario.screenKey,
          }),
        });
      }
    }

    // 3. Seed manually staged temporary scenarios before reconciling executed results
    const stagedAddItems = pendingSystemOps.adds || [];
    for (const a of stagedAddItems) {
      const nf = normalizeSpecPath(a.testFile);
      const g = ensureGroup(nf, {
        routes: a.targetRoute ? [a.targetRoute] : [],
      });
      if (!g) continue;
      g.hasDraft = true;
      if (!discoveredDiskFiles.has(nf)) g.hasDraftOnly = true;
      const title = a.testName || a.title;
      if (!title) continue;
      upsertScenario(
        g,
        {
          id: a.id,
          title,
          testFile: g.filePath,
          code: a.code,
          targetRoute: a.targetRoute || null,
          screenKey: a.screenKey || null,
          status: "NOT_RUN",
          origin: "PROJECT_EXISTING",
          stagedTemp: true,
        },
        { preferIncoming: true },
      );
    }

    // 4. Reconcile executed scenarios into disk & active draft groups (updates status/duration in place, zero duplicates)
    for (const tf of executedTestFiles || []) {
      const normGroupPath = normalizeSpecPath(tf.filePath);
      for (const sc of tf.scenarios || []) {
        const title = sc.title || sc.testName || "Unnamed scenario";
        const keyTitle = title.trim().toLowerCase();
        const normTestFile = normalizeSpecPath(sc.testFile || normGroupPath);
        let targetGroup =
          normTestFile && normTestFile !== "unknown" && byFile.has(normTestFile)
            ? byFile.get(normTestFile)
            : null;
        if (
          !targetGroup &&
          normGroupPath &&
          normGroupPath !== "unknown" &&
          byFile.has(normGroupPath)
        ) {
          targetGroup = byFile.get(normGroupPath);
        }
        if (!targetGroup) {
          for (const candidate of byFile.values()) {
            if (candidate.scenarioByKey.has(keyTitle)) {
              targetGroup = candidate;
              break;
            }
          }
        }
        if (
          !targetGroup &&
          discoveredDiskFiles.size === 0 &&
          draftFiles.length === 0 &&
          stagedAddItems.length === 0 &&
          normTestFile &&
          normTestFile !== "unknown"
        ) {
          targetGroup = ensureGroup(normTestFile);
        }
        if (!targetGroup) continue;
        upsertScenario(
          targetGroup,
          {
            ...sc,
            testFile: targetGroup.filePath,
            title,
            origin: normalizeSystemOrigin(sc.origin, targetGroup.filePath),
          },
          { preferIncoming: true },
        );
      }
    }

    // 5. Merge catalog scenarios not yet seeded
    for (const cs of catalogData?.scenarios || []) {
      const g = ensureGroup(cs.filePath || cs.testFile, {
        featureName: cs.featureName || cs.feature || "",
        routes: cs.route ? [cs.route] : [],
        fullStackCompatible: cs.fullStackCompatible,
      });
      if (!g) continue;
      const title = cs.title || cs.name || cs.testName;
      if (!title) continue;
      upsertScenario(g, {
        id: cs.id || `${g.filePath}::${title}`,
        title,
        testFile: g.filePath,
        status: "NOT_RUN",
        origin: normalizeSystemOrigin(cs.origin, g.filePath),
        featureName: cs.featureName || "",
      });
    }

    // 6. Attach feature metadata if available
    for (const feat of featuresData?.features || []) {
      for (const f of feat.files || feat.testFiles || []) {
        ensureGroup(f, {
          featureName: feat.name || feat.title || "",
          routes: feat.routes || [],
        });
      }
    }

    // 5. Merge pending generated AI tests (treated cleanly as AI origin, auto-applied on Run)
=======
    // 2. Merge pending generated AI tests BEFORE reconciling executed results
    // so executed pass/fail statuses attach cleanly to draft scenarios as well.
>>>>>>> Stashed changes
    const draftActive =
      latestDraft &&
      !latestDraft.applied &&
      !latestDraft.appliedAt &&
      ["GENERATED", "REVIEWED", "PENDING", "DRAFT"].includes(
        String(
          latestDraft.state || latestDraft.status || "DRAFT",
        ).toUpperCase(),
      );

    const draftFiles = draftActive
      ? Array.isArray(latestDraft.files) && latestDraft.files.length > 0
        ? latestDraft.files
        : latestDraft.filePath
          ? [
              {
                filePath: latestDraft.filePath,
                content: latestDraft.code || "",
                scenarios: latestDraft.scenarios || [],
              },
            ]
          : []
      : [];

    for (const df of draftFiles) {
      const hadExisting = byFile.has(normalizeSpecPath(df.filePath));
      const g = ensureGroup(df.filePath);
      if (!g) continue;
      g.hasDraft = true;
      if (!hadExisting) g.hasDraftOnly = true;
      const codeTitles = extractDraftTitlesFromCode(df.content || "");
      const metaByTitle = new Map(
        (Array.isArray(df.scenarios) ? df.scenarios : [])
          .filter((s) => s?.title || s?.name)
          .map((s) => [
            String(s.title || s.name)
              .trim()
              .toLowerCase(),
            s,
          ]),
      );
      const draftScenarios =
        codeTitles.length > 0
          ? codeTitles.map(
              (title) =>
                metaByTitle.get(title.trim().toLowerCase()) || { title },
            )
          : Array.from(metaByTitle.values());
      for (const scenario of draftScenarios) {
        const t = scenario.title || scenario.name;
        if (!t) continue;
        upsertScenario(g, {
          id: `ai::${g.filePath}::${t}`,
          title: t,
          testFile: g.filePath,
          status: "NOT_RUN",
          origin: "AI",
          ...(scenario.caseKey !== undefined && { caseKey: scenario.caseKey }),
          ...(scenario.planItemId !== undefined && {
            planItemId: scenario.planItemId,
          }),
        });
      }
    }

    // 3. Reconcile executed scenarios into disk & draft groups (updates status/duration in place, zero duplicates, never drops failing runs)
    for (const tf of executedTestFiles || []) {
      const normGroupPath = normalizeSpecPath(tf.filePath);
      for (const sc of tf.scenarios || []) {
        const title = sc.title || sc.testName || "Unnamed scenario";
        const keyTitle = title.trim().toLowerCase();
        const normTestFile = normalizeSpecPath(sc.testFile || normGroupPath);
        let targetGroup =
          normTestFile && normTestFile !== "unknown" && byFile.has(normTestFile)
            ? byFile.get(normTestFile)
            : null;
        if (
          !targetGroup &&
          normGroupPath &&
          normGroupPath !== "unknown" &&
          byFile.has(normGroupPath)
        ) {
          targetGroup = byFile.get(normGroupPath);
        }
        if (!targetGroup) {
          for (const candidate of byFile.values()) {
            if (candidate.scenarioByKey.has(keyTitle)) {
              targetGroup = candidate;
              break;
            }
          }
        }
        if (
          !targetGroup &&
          normTestFile &&
          normTestFile !== "unknown"
        ) {
          targetGroup = ensureGroup(normTestFile);
        }
        if (!targetGroup && normGroupPath && normGroupPath !== "unknown") {
          targetGroup = ensureGroup(normGroupPath);
        }
        if (!targetGroup) continue;
        upsertScenario(
          targetGroup,
          {
            ...sc,
            testFile: targetGroup.filePath,
            title,
            origin: normalizeSystemOrigin(sc.origin, targetGroup.filePath),
          },
          { preferIncoming: true },
        );
      }
    }

    // 4. Merge catalog scenarios not yet seeded
    for (const cs of catalogData?.scenarios || []) {
      const g = ensureGroup(cs.filePath || cs.testFile, {
        featureName: cs.featureName || cs.feature || "",
        routes: cs.route ? [cs.route] : [],
        fullStackCompatible: cs.fullStackCompatible,
      });
      if (!g) continue;
      const title = cs.title || cs.name || cs.testName;
      if (!title) continue;
      upsertScenario(g, {
        id: cs.id || `${g.filePath}::${title}`,
        title,
        testFile: g.filePath,
        status: "NOT_RUN",
        origin: normalizeSystemOrigin(cs.origin, g.filePath),
        featureName: cs.featureName || "",
      });
    }

    // 5. Attach feature metadata if available
    for (const feat of featuresData?.features || []) {
      for (const f of feat.files || feat.testFiles || []) {
        ensureGroup(f, {
          featureName: feat.name || feat.title || "",
          routes: feat.routes || [],
        });
      }
    }

    const realGroups = Array.from(byFile.values()).map((g) => {
      const baseScenarios = Array.from(g.scenarioByKey.values());
      const scenarios = baseScenarios
        .filter((sc) => {
          const t = {
            key: sc.id,
            id: sc.id,
            testFile: sc.testFile || g.filePath,
            testName: sc.title || sc.testName,
          };
          const stagedDeleted = (pendingSystemOps.deletes || []).some((d) =>
            matchesStagedTarget(d, t),
          );
          const hiddenInWorkspace = (hiddenSystemTests || []).some((h) =>
            matchesStagedTarget(h, t),
          );
          return !stagedDeleted && !hiddenInWorkspace;
        })
        .map((sc) => {
          const t = {
            key: sc.id,
            id: sc.id,
            testFile: sc.testFile || g.filePath,
            testName: sc.title || sc.testName,
          };
          const upd = (pendingSystemOps.updates || []).find((u) =>
            matchesStagedTarget(u, t),
          );
          if (!upd) return sc;
          return {
            ...sc,
            title: upd.testName || sc.title,
            code: upd.code,
            stagedEdit: true,
          };
        });
      return {
        ...g,
        scenarios,
        routes: Array.from(g.routes),
        caseCov: getSystemGroupCaseCoverage(g, scenarios),
      };
    });

    // 6. Follow Unit & Integration Test: until Scan E2E is run (when no executed runs exist),
    // do NOT display raw .spec files as fake top-level Screen rows.
    const scannedScreens = Array.isArray(catalogData?.e2eDiscovery?.screens)
      ? catalogData.e2eDiscovery.screens
      : [];
    const hasScanBeenRun = Boolean(catalogData?.e2eDiscovery?.scannedAt);
    if (scannedScreens.length === 0) {
      if (
        !hasScanBeenRun &&
        executedTestFiles.length === 0 &&
        !summaryData?.hasRun
      ) {
        return [];
      }
      return realGroups;
    }

    const specMappingByPath = new Map();
    for (const sm of catalogData?.e2eDiscovery?.specMappings || []) {
      const nf = normalizeSpecPath(sm.filePath);
      if (nf) specMappingByPath.set(nf, sm);
    }

    const screenBuckets = scannedScreens.map((screen) => ({
      screen,
      matchedScenarios: [],
      matchedSpecFiles: new Set(),
      hasDraft: false,
      hasDraftOnly: false,
      anyFullStack: false,
      anyMockedOnly: false,
    }));

    const scoreScreenMatch = (screen, rg, sc) => {
      const screenNameLower = String(screen.name || "").toLowerCase();
      const screenRoute = String(screen.route || "/");
      const screenFileBase = String(screen.screenFile || "")
        .split("/")
        .pop()
        ?.replace(/\.[a-z0-9]+$/i, "")
        .toLowerCase();
      const screenFileStem = screenFileBase?.replace(
        /(?:page|screen|view)$/i,
        "",
      );
      const rgPath = normalizeSpecPath(sc.testFile || rg.filePath);
      const specHint = specMappingByPath.get(rgPath);
      const specRoutes = Array.isArray(specHint?.routes) ? specHint.routes : [];
      const specApis = Array.isArray(specHint?.apis) ? specHint.apis : [];
      const rgRoutes = Array.isArray(rg.routes) ? rg.routes : [];
      const titleLower = String(sc.title || sc.testName || "").toLowerCase();
      const featureLower = String(
        sc.featureName || rg.featureName || "",
      ).toLowerCase();
      const pathLower = rgPath.toLowerCase();

      let score = 0;
      if (
        (sc.screenKey &&
          (screen.key === sc.screenKey ||
            `screen::${screen.route || "/"}::${screen.name || ""}` ===
              sc.screenKey)) ||
        (sc.targetRoute && sc.targetRoute === screenRoute)
      ) {
        score += 50;
      }
      for (const api of screen.apis || []) {
        const apiPath = String(api?.path || "")
          .replace(/^https?:\/\/[^/]+/i, "")
          .toLowerCase();
        if (!apiPath) continue;
        if (
          specApis.some((sa) => String(sa).toLowerCase().includes(apiPath)) ||
          titleLower.includes(apiPath)
        ) {
          score += 5;
          break;
        }
      }
      if (
        screenRoute !== "/" &&
        (rgRoutes.includes(screenRoute) ||
          specRoutes.includes(screenRoute) ||
          titleLower.includes(screenRoute.toLowerCase()))
      ) {
        score += 4;
      }
      if (
        screenNameLower &&
        screenNameLower !== "home" &&
        (titleLower.includes(screenNameLower) ||
          featureLower.includes(screenNameLower) ||
          pathLower.includes(screenNameLower))
      ) {
        score += 3;
      }
      if (
        screenFileBase &&
        !["index", "app", "main"].includes(screenFileBase) &&
        (titleLower.includes(screenFileBase) ||
          featureLower.includes(screenFileBase) ||
          pathLower.includes(screenFileBase) ||
          (screenFileStem &&
            screenFileStem.length >= 3 &&
            (titleLower.includes(screenFileStem) ||
              featureLower.includes(screenFileStem) ||
              pathLower.includes(screenFileStem))))
      ) {
        score += 3;
      }
      for (const comp of screen.components || []) {
        const cname = String(comp?.name || "").toLowerCase();
        if (
          cname.length >= 3 &&
          (titleLower.includes(cname) || featureLower.includes(cname))
        ) {
          score += 3;
          break;
        }
      }
      if (
        screenRoute === "/" &&
        (specRoutes.includes("/") || rgRoutes.includes("/"))
      ) {
        score += 2;
      }
      return score;
    };

    const primaryRootBucket =
      screenBuckets.find((b) => String(b.screen.route || "/") === "/") ||
      screenBuckets[0];

    for (const rg of realGroups) {
      for (const sc of rg.scenarios || []) {
        let bestBucket = null;
        let bestScore = 0;
        for (const bucket of screenBuckets) {
          const s = scoreScreenMatch(bucket.screen, rg, sc);
          if (s > bestScore) {
            bestScore = s;
            bestBucket = bucket;
          }
        }
        const targetBucket = bestBucket || primaryRootBucket;
        if (!targetBucket) continue;
        const testFile = sc.testFile || rg.filePath;
        targetBucket.matchedScenarios.push({
          ...sc,
          testFile,
          screenName: targetBucket.screen.name,
          screenFile: targetBucket.screen.screenFile,
          screenRoute: String(targetBucket.screen.route || "/"),
        });
        targetBucket.matchedSpecFiles.add(testFile);
        if (rg.hasDraft) targetBucket.hasDraft = true;
        if (rg.hasDraftOnly) targetBucket.hasDraftOnly = true;
        if (rg.fullStackCompatible === false) targetBucket.anyMockedOnly = true;
        else targetBucket.anyFullStack = true;
      }
    }

    return screenBuckets.map((bucket) => {
      const {
        screen,
        matchedScenarios,
        matchedSpecFiles,
        hasDraft,
        hasDraftOnly,
        anyFullStack,
        anyMockedOnly,
      } = bucket;
      const screenRoute = String(screen.route || "/");
      const stub = {
        key: screen.id || `screen:${screen.screenFile}`,
        filePath: screen.id || `screen:${screen.screenFile}`,
        displayName: screen.name || screen.screenFile,
        screenName: screen.name || screen.screenFile,
        screenFile: screen.screenFile,
        isScreenRow: true,
        targetRoute: screenRoute,
        routes: [screenRoute],
        components: screen.components || [],
        apis: screen.apis || [],
        models: screen.models || [],
        controls: screen.controls || [],
        specFiles: Array.from(matchedSpecFiles),
        hasDraft,
        hasDraftOnly,
        fullStackCompatible:
          matchedScenarios.length > 0
            ? anyFullStack
              ? true
              : !anyMockedOnly
            : true,
        scenarios: matchedScenarios,
      };
      return {
        ...stub,
        caseCov: getSystemGroupCaseCoverage(stub, matchedScenarios),
      };
    });
  }, [
    frameworksData,
    activeFramework,
    executedTestFiles,
    catalogData,
    featuresData,
    latestDraft,
    testPlans,
    pendingSystemOps,
    summaryData?.hasRun,
  ]);

  const specCompatibility = useMemo(() => {
    const map = new Map();
    for (const g of specGroups) {
      if (g.isScreenRow) {
        for (const sf of g.specFiles || []) {
          if (!map.has(sf)) map.set(sf, g.fullStackCompatible);
        }
      } else if (g.filePath) {
        map.set(g.filePath, g.fullStackCompatible);
      }
    }
    return map;
  }, [specGroups]);

  // Unified telemetry counters
  const telemetry = useMemo(() => {
    const allScenarios = specGroups.flatMap((g) => g.scenarios || []);
    const countedPassed = allScenarios.filter((s) =>
      ["PASS", "PASSED"].includes(String(s.status || "").toUpperCase()),
    ).length;
    const countedFailed = allScenarios.filter((s) =>
      ["FAIL", "FAILED", "ERROR", "TIMEDOUT", "INTERRUPTED"].includes(
        String(s.status || "").toUpperCase(),
      ),
    ).length;
    const countedFlaky = allScenarios.filter(
      (s) => String(s.status || "").toUpperCase() === "FLAKY",
    ).length;
    const hasSummaryCounts =
      Boolean(summaryData?.hasRun) && typeof summaryData?.totalTests === "number";
    const totalScenarios = hasSummaryCounts
      ? summaryData.totalTests
      : allScenarios.length;
    const passedScenarios = hasSummaryCounts
      ? (summaryData.passedTests ?? countedPassed)
      : countedPassed;
    const failedScenarios = hasSummaryCounts
      ? (summaryData.failedTests ?? countedFailed)
      : countedFailed;
    const flakyScenarios = hasSummaryCounts
      ? (summaryData.flakyTests ?? countedFlaky)
      : countedFlaky;
    const passRate =
      totalScenarios > 0
        ? Math.round((passedScenarios / totalScenarios) * 100)
        : 0;

    const totalCases = specGroups.reduce(
      (sum, g) => sum + (g.caseCov?.totalRequired || 0),
      0,
    );
    const coveredCases = specGroups.reduce(
      (sum, g) => sum + (g.caseCov?.coveredCount || 0),
      0,
    );

    // Compute measured Istanbul coverage across frontend/backend tiers if available
    const covObj =
      summaryData?.coverageSummary || workspace.assessment?.coverage || null;
    const tiers = covObj?.tiers || {};
    let covCoveredLines = 0;
    let covTotalLines = 0;
    let covCoveredStmts = 0;
    let covTotalStmts = 0;
    let covCoveredFuncs = 0;
    let covTotalFuncs = 0;
    let covCoveredBranches = 0;
    let covTotalBranches = 0;
    for (const tier of Object.values(tiers)) {
      if (!tier?.counters) continue;
      covCoveredLines += Number(tier.counters.lines?.covered || 0);
      covTotalLines += Number(tier.counters.lines?.total || 0);
      covCoveredStmts += Number(tier.counters.statements?.covered || 0);
      covTotalStmts += Number(tier.counters.statements?.total || 0);
      covCoveredFuncs += Number(tier.counters.functions?.covered || 0);
      covTotalFuncs += Number(tier.counters.functions?.total || 0);
      covCoveredBranches += Number(tier.counters.branches?.covered || 0);
      covTotalBranches += Number(tier.counters.branches?.total || 0);
    }
    const calcPct = (cov, tot, fallback, allowZeroRule7 = false) =>
      tot > 0
        ? Number(((cov * 100) / tot).toFixed(1))
        : allowZeroRule7 && covCoveredLines > 0
          ? 100
          : (fallback ?? null);
    const codeLinesPct = calcPct(
      covCoveredLines,
      covTotalLines,
      covObj?.linesPct,
    );
    const codeStmtsPct = calcPct(
      covCoveredStmts,
      covTotalStmts,
      covObj?.statementsPct,
    );
    const codeFuncsPct = calcPct(
      covCoveredFuncs,
      covTotalFuncs,
      covObj?.functionsPct,
      true,
    );
    const codeBranchesPct = calcPct(
      covCoveredBranches,
      covTotalBranches,
      covObj?.branchesPct,
      true,
    );
    const hasCodeCoverage = codeLinesPct !== null || covObj?.linesPct != null;
    const codeAvgPct = hasCodeCoverage
      ? computeFourMetricAveragePct({
          branches: codeBranchesPct ?? 0,
          lines: codeLinesPct ?? 0,
          functions: codeFuncsPct ?? 0,
          statements: codeStmtsPct ?? 0,
        })
      : null;

    const isPassStatus = (s) =>
      ["PASS", "PASSED"].includes(String(s?.status || "").toUpperCase());
    const coveredScreens = specGroups.filter((g) => {
      const scs = g.scenarios || [];
      if (scs.length === 0) return false;
      return scs.some(isPassStatus) || (g.caseCov?.passedCasesCount || 0) > 0;
    }).length;
    const partialScreens = specGroups.filter((g) => {
      const scs = g.scenarios || [];
      if (scs.length === 0) return false;
      const anyPassed =
        scs.some(isPassStatus) || (g.caseCov?.passedCasesCount || 0) > 0;
      const allPassed = scs.every(isPassStatus);
      const casesMet =
        !g.caseCov?.totalRequired ||
        g.caseCov.passedCasesCount >= g.caseCov.totalRequired;
      return anyPassed && (!allPassed || !casesMet);
    }).length;

    return {
      totalSpecs: specGroups.length,
      coveredScreens,
      partialScreens,
      totalScenarios,
      passedScenarios,
      failedScenarios,
      flakyScenarios,
      passRate,
      totalCases,
      coveredCases,
      codeLinesPct: codeLinesPct ?? 0,
      codeStmtsPct: codeStmtsPct ?? 0,
      codeFuncsPct: codeFuncsPct ?? 0,
      codeBranchesPct: codeBranchesPct ?? 0,
      codeAvgPct,
      hasCodeCoverage,
      durationMs: summaryData?.durationMs ?? 0,
      hasRun:
        Boolean(summaryData?.hasRun) ||
        passedScenarios + failedScenarios + flakyScenarios > 0,
    };
  }, [specGroups, summaryData, workspace.assessment]);

  // Sync context to AI Chatbot
  useChatTestContext(onChatContextChange, {
    projectId,
    snapshotId,
    testType: "system",
    testRunId: summaryData?.testRunId,
    scenarioId: inspectedScenario?.id,
    displayedMetrics: {
      kind: "system",
      tab: activeTab,
      framework: summaryData?.runner || activeFramework,
      executionMode,
      assessmentId: workspace.assessment?.id,
      state: telemetry.hasRun ? "ready" : loading ? "loading" : "not-run",
      counts: telemetry.hasRun
        ? {
            scenarios: telemetry.totalScenarios,
            passed: telemetry.passedScenarios,
            failed: telemetry.failedScenarios,
            flaky: telemetry.flakyScenarios,
            durationMs: telemetry.durationMs,
            passRate: telemetry.passRate,
          }
        : undefined,
    },
  });

  const flushPendingSystemOps = useCallback(
    async ({ reload = true } = {}) => {
      if (!snapshotId || countStagedOps(pendingSystemOps) === 0) return true;
      setIsApplyingPending(true);
      setError(null);
      try {
        for (const d of pendingSystemOps.deletes || []) {
          await deleteSystemTestCaseApi(snapshotId, {
            testFile: d.testFile,
            testName: d.testName || d.title,
          });
        }
        for (const u of pendingSystemOps.updates || []) {
          await updateSystemTestCaseApi(snapshotId, {
            testFile: u.testFile,
            testName: u.originalTestName || u.testName,
            code: u.code,
          });
        }
        for (const a of pendingSystemOps.adds || []) {
          await addSystemTestCaseApi(snapshotId, {
            testFile: a.testFile,
            testName: a.testName,
            code: a.code,
            runner: a.framework || activeFramework,
          });
        }
        const cleared = { deletes: [], updates: [], adds: [] };
        setPendingSystemOps(cleared);
        saveStagedOps("system", snapshotId, cleared);
        if (projectId) invalidateProjectTree(projectId, snapshotId);
        if (reload) refreshData();
        setNotice(
          "Applied all temporary system test edits, additions, and deletions to spec files.",
        );
        return true;
      } catch (err) {
        setError(
          err.response?.data?.message ||
            err.message ||
            "Failed to apply temporary system test changes.",
        );
        return false;
      } finally {
        setIsApplyingPending(false);
      }
    },
    [snapshotId, pendingSystemOps, activeFramework, projectId, refreshData],
  );

  // Execute System Tests (both user PROJECT_EXISTING and temporary UI drafts/scenarios without mutating disk)
  const handleRunTests = useCallback(
    async ({
      selectedFiles = null,
      selectedTitles = null,
      onlyFile = null,
      targetLabel = null,
      watch,
      pendingOpsOverride = null,
      skipEnvCheck = false,
    } = {}) => {
      if (!projectAccess.can("tests.run") || !snapshotId) return;
      if (runRequestRef.current || activeJobRef.current) return;

      runRequestRef.current = true;
      setError(null);
      setNotice(null);

      try {
        const activePendingOps = pendingOpsOverride || pendingSystemOps;
        const diskFiles = getFrameworkSpecFiles(frameworksData, activeFramework)
          .map((file) =>
            normalizeSpecPath(
              typeof file === "string" ? file : file.filePath || file.path,
            ),
          )
          .filter(Boolean);
        const diskFilesSet = new Set(diskFiles);
        const draftOnlyFiles = new Set();
        for (const g of specGroups) {
          if (g.hasDraftOnly) {
            if (g.isScreenRow) {
              for (const sf of g.specFiles || []) {
                const normalized = normalizeSpecPath(sf);
                if (normalized && !diskFilesSet.has(normalized)) {
                  draftOnlyFiles.add(normalized);
                }
              }
            } else if (g.filePath) {
              const normalized = normalizeSpecPath(g.filePath);
              if (normalized && !diskFilesSet.has(normalized)) {
                draftOnlyFiles.add(normalized);
              }
            }
          }
        }
        for (const a of activePendingOps?.adds || []) {
          const normalized = normalizeSpecPath(a?.testFile);
          if (normalized && !diskFilesSet.has(normalized)) {
            draftOnlyFiles.add(normalized);
          }
        }
        const allSuiteFiles = Array.from(
          new Set([
            ...diskFiles,
            ...Array.from(specCompatibility.keys()),
            ...Array.from(draftOnlyFiles),
          ]),
        );
        const requestedFiles = selectedFiles?.length
          ? selectedFiles
          : onlyFile
            ? [onlyFile]
            : null;
        let effectiveSelectedFiles = requestedFiles
          ? requestedFiles.map(normalizeSpecPath).filter(Boolean)
          : allSuiteFiles;

<<<<<<< Updated upstream
        // Generated AI drafts and UI-staged additions/edits stay non-destructive:
        // package them as draftTests so the worker runs them in isolation before Apply.
        const effectiveFileSetForDrafts = new Set(
          effectiveSelectedFiles.map(normalizeSpecPath),
        );
        const latestDraftFiles =
          latestDraft && !latestDraft.applied && !latestDraft.appliedAt
            ? Array.isArray(latestDraft.files) && latestDraft.files.length > 0
              ? latestDraft.files
              : latestDraft.filePath && latestDraft.code
                ? [
                    {
                      filePath: latestDraft.filePath,
                      content: latestDraft.code,
                    },
                  ]
                : []
            : [];
        const latestPrimaryNorm = normalizeSpecPath(latestDraft?.filePath);
        const matchedDraftOnly = effectiveSelectedFiles.some((f) =>
          draftOnlyFiles.has(normalizeSpecPath(f)),
        );
        const draftId = latestDraft?.aiTestId || latestDraft?.id;
        const matchedLatestDraftFile = latestDraftFiles.some((df) =>
          effectiveFileSetForDrafts.has(normalizeSpecPath(df.filePath)),
        );
        const runnableDraftId =
          draftId && (matchedLatestDraftFile || matchedDraftOnly)
            ? draftId
            : null;
        const runnableDraftHash = runnableDraftId
          ? latestDraft?.candidateHash || null
          : null;

        const draftTestsForRun = [];
        for (const df of latestDraftFiles) {
          const normDf = normalizeSpecPath(df?.filePath);
          const code = typeof df?.content === "string" ? df.content : "";
          if (!normDf || !code.trim()) continue;
          if (!effectiveFileSetForDrafts.has(normDf)) continue;
          if (runnableDraftId && normDf === latestPrimaryNorm) continue;
          draftTestsForRun.push({
            testFile: normDf,
            code,
            runner: activeFramework === "cypress" ? "cypress" : "playwright",
          });
        }
        for (const a of activePendingOps?.adds || []) {
          const normAdd = normalizeSpecPath(a?.testFile);
          if (!normAdd || !String(a?.code || "").trim()) continue;
          if (!effectiveFileSetForDrafts.has(normAdd)) continue;
          draftTestsForRun.push({
            testFile: normAdd,
            testName: a.testName || a.title || "",
            code: a.code,
            mode: "add",
            runner: a.framework || activeFramework || "playwright",
          });
        }
        for (const u of activePendingOps?.updates || []) {
          const normUpd = normalizeSpecPath(u?.testFile);
          if (!normUpd || !String(u?.code || "").trim()) continue;
          if (!effectiveFileSetForDrafts.has(normUpd)) continue;
          draftTestsForRun.push({
            testFile: normUpd,
            testName: u.testName || u.title || "",
            originalTestName: u.originalTestName || u.testName || "",
            code: u.code,
            mode: "update",
            runner: activeFramework === "cypress" ? "cypress" : "playwright",
          });
        }

        const hasDraftOrStagedPayload =
          Boolean(runnableDraftId) ||
          matchedDraftOnly ||
          draftTestsForRun.length > 0;

=======
        // Auto-apply any pending generated System draft before running so Playwright
        // runs via /assessments and collects full Istanbul code coverage immediately.
        const needsDraftRun = effectiveSelectedFiles.some((f) =>
          draftOnlyFiles.has(normalizeSpecPath(f)),
        );
        const draftId = latestDraft?.aiTestId || latestDraft?.id;
        let runnableDraftId = needsDraftRun && draftId ? draftId : null;
        let runnableDraftHash = runnableDraftId
          ? latestDraft?.candidateHash || null
          : null;

        if (runnableDraftId && runnableDraftHash) {
          try {
            await systemEvidenceRequest(
              snapshotId,
              `generation-drafts/${runnableDraftId}/apply`,
              {
                method: "POST",
                data: {
                  expectedCandidateHash: runnableDraftHash,
                  reviewed: true,
                  approveSharedSetup: true,
                  autoApply: true,
                },
              },
            );
            setLatestDraft(null);
            if (projectId) invalidateProjectTree(projectId, snapshotId);
            runnableDraftId = null;
            runnableDraftHash = null;
          } catch (autoApplyErr) {
            console.warn(
              "[SystemTest] Could not auto-apply draft before run; falling back to draft runner:",
              autoApplyErr?.response?.data?.message || autoApplyErr?.message || autoApplyErr,
            );
          }
        }

>>>>>>> Stashed changes
        if (effectiveSelectedFiles.length === 0) {
          setError(NO_RUNNABLE_TESTS);
          return;
        }

        if (executionMode === "full" && !skipEnvCheck) {
          let latestSetup = setupReport;
          if (!latestSetup) {
            latestSetup = await systemEvidenceRequest(
              snapshotId,
              "setup",
            ).catch(() => null);
            if (latestSetup) setSetupReport(latestSetup);
          }
          if (shouldPromptSetupBeforeRun(latestSetup, { executionMode })) {
            const missing = getMissingSystemEnvVariables(latestSetup);
            pendingRunRef.current = {
              selectedFiles,
              selectedTitles,
              onlyFile,
              targetLabel,
              watch,
              pendingOpsOverride,
            };
            setPendingRunSetupActive(true);
            setFocusServiceId(missing.find((m) => m.serviceId)?.serviceId);
            setSetupOpen(true);
            return;
          }
        }

        const runWatch = watch !== undefined ? Boolean(watch) : watchMode;
        const planned = [];
        const seenPlannedKeys = new Set();
        const selectedTitleSet =
          Array.isArray(selectedTitles) && selectedTitles.length > 0
            ? new Set(selectedTitles.map((t) => String(t).trim().toLowerCase()))
            : null;
        const effectiveFileSet = new Set(
          effectiveSelectedFiles.map(normalizeSpecPath),
        );
        for (const g of specGroups) {
          for (const sc of g.scenarios || []) {
            const title = sc.title || sc.testName;
            const sf = normalizeSpecPath(sc.testFile || g.filePath);
            if (!title) continue;
            if (effectiveFileSet.size > 0 && sf && !effectiveFileSet.has(sf))
              continue;
            if (
              selectedTitleSet &&
              !selectedTitleSet.has(String(title).trim().toLowerCase())
            )
              continue;
            const key = `${sf}::${String(title).trim().toLowerCase()}`;
            if (seenPlannedKeys.has(key)) continue;
            seenPlannedKeys.add(key);
            planned.push({ title, testFile: sf || sc.testFile || g.filePath });
          }
        }
        for (const a of pendingOpsOverride?.adds || []) {
          const title = a.testName || a.title;
          const sf = normalizeSpecPath(a.testFile);
          if (!title) continue;
          if (effectiveFileSet.size > 0 && sf && !effectiveFileSet.has(sf))
            continue;
          if (
            selectedTitleSet &&
            !selectedTitleSet.has(String(title).trim().toLowerCase())
          )
            continue;
          const key = `${sf}::${String(title).trim().toLowerCase()}`;
          if (seenPlannedKeys.has(key)) continue;
          seenPlannedKeys.add(key);
          planned.push({ title, testFile: sf || a.testFile });
        }
        setActivePlannedScenarios(planned);
        activeRunWatchRef.current = runWatch;
        setActiveRunWatch(runWatch);
        if (runWatch) {
          setWatchRecording({
            runKey: null,
            jobId: null,
            assessmentId: null,
            startedAtMs: null,
            frames: [],
            events: [],
          });
          setActiveTab("live");
        }
        setRunningTests(true);
        setRunningTarget(targetLabel || onlyFile || "suite");
        setJobProgress({
          progress: 5,
          stage: "Starting",
          message: selectedTitles?.length
            ? `Queuing ${selectedTitles.length} selected scenario(s)...`
            : selectedFiles?.length
              ? `Queuing ${effectiveSelectedFiles.length} selected spec file(s)...`
              : runWatch
                ? `Queuing System Test Watch Run (${effectiveSelectedFiles.length} spec file(s))...`
                : `Queuing System Test Coverage Run (${effectiveSelectedFiles.length} spec file(s))...`,
        });

        let responseData = null;

        // Prefer /assessments for Playwright only when running applied disk suites (no unapplied drafts or staged edits).
        if (activeFramework === "playwright" && !hasDraftOrStagedPayload) {
          try {
            const capabilities = await systemEvidenceRequest(
              snapshotId,
              "capabilities",
            ).catch(() => null);
            if (capabilities?.enabled && capabilities.coverageEnabled) {
              const assessRes = await systemEvidenceRequest(
                snapshotId,
                "assessments",
                {
                  method: "POST",
                  data: {
                    autoDiscover: true,
                    runner: "playwright",
                    executionMode,
                    allowGenerate: false,
                    headed: headedMode,
                    watch: runWatch,
                    repeatRuns: 1,
                    selectedFiles: effectiveSelectedFiles,
                    ...(selectedTitles?.length ? { selectedTitles } : {}),
                  },
                },
              );
              if (assessRes?.jobId) {
                responseData = assessRes;
              }
            }
          } catch {
            // Fall through cleanly to runSystemTest
          }
        }

        if (!responseData) {
          const runRes = await runSystemTest(snapshotId, {
            framework: activeFramework,
            executionMode,
            testFile: effectiveSelectedFiles.includes(onlyFile)
              ? onlyFile
              : undefined,
            selectedFiles: effectiveSelectedFiles,
            selectedTitles: selectedTitles?.length ? selectedTitles : undefined,
            draftId: runnableDraftId,
            expectedCandidateHash: runnableDraftHash,
            ...(draftTestsForRun.length > 0
              ? { draftTests: draftTestsForRun }
              : {}),
            headed: headedMode,
            watch: runWatch,
          });
          responseData = runRes?.data || runRes;
        }

        const jid = responseData?.jobId;
        if (!jid) {
          throw new Error("Server did not return a system test job ID.");
        }

        activeJobRef.current = jid;
        activeRunWatchRef.current = runWatch;
        setActiveRunWatch(runWatch);
        if (runWatch) {
          setWatchRecording({
            runKey: responseData.assessmentId || responseData.id || jid,
            jobId: jid,
            assessmentId: responseData.assessmentId || responseData.id || null,
            startedAtMs: null,
            frames: [],
            events: [],
          });
        }
        setActiveJobId(jid);
        setCompletedJob(null);
        setActiveAssessmentId(
          responseData.assessmentId || responseData.id || null,
        );
        setRefreshKey((k) => k + 1);
      } catch (err) {
        setRunningTests(false);
        setRunningTarget(null);
        setJobProgress(null);
        const msg =
          err.response?.data?.message ||
          err.message ||
          "Failed to start system test run.";
        if (
          err.response?.data?.code === "SYSTEM_TEST_ENVIRONMENT_REQUIRED" ||
          /requires test environment configuration/i.test(msg)
        ) {
          setSetupOpen(true);
        }
        setError(msg);
      } finally {
        runRequestRef.current = false;
      }
    },
    [
      projectAccess,
      projectId,
      snapshotId,
      activeFramework,
      executionMode,
      headedMode,
      watchMode,
      frameworksData,
      latestDraft,
      specGroups,
      specCompatibility,
      pendingSystemOps,
      setupReport,
      refreshData,
    ],
  );
  handleRunTestsRef.current = handleRunTests;

  // Sync spec catalog & scan distinct Screens for E2E (restores workspace-hidden project tests)
  const handleSyncCatalog = async () => {
    if (!snapshotId || syncingCatalog) return;
    setSyncingCatalog(true);
    setError(null);
    setHiddenSystemTests([]);
    saveHiddenProjectTests("system", snapshotId, []);
    setPendingSystemOps((prev) => {
      if (!prev?.deletes?.length) return prev;
      return { ...prev, deletes: [] };
    });
    try {
      const synced = await systemEvidenceRequest(snapshotId, "catalog/sync", {
        method: "POST",
      });
      if (synced) setCatalogData(synced);
      const counts = synced?.e2eDiscovery?.counts;
      if (counts) {
        setNotice(
          `E2E scan complete: ${counts.screens ?? 0} screen(s), ${counts.specs ?? 0} spec file(s).`,
        );
      } else {
        setNotice("Spec files scanned and synced into catalog.");
      }
      refreshData();
    } catch (err) {
      setError(
        err.response?.data?.message ||
          err.message ||
          "Failed to sync spec catalog.",
      );
    } finally {
      setSyncingCatalog(false);
    }
  };

  // Apply pending AI Draft inline from Matrix
  const handleApplyDraft = async (draft) => {
    if (!snapshotId || (!draft?.aiTestId && !draft?.id)) return;
    const draftId = draft.aiTestId || draft.id;
    setApplyingDraft(true);
    setError(null);
    try {
      await systemEvidenceRequest(
        snapshotId,
        `generation-drafts/${draftId}/apply`,
        {
          method: "POST",
          data: {
            expectedCandidateHash: draft.candidateHash,
            reviewed: true,
            approveSharedSetup: true,
          },
        },
      );
      setNotice("AI generated system tests applied to workspace.");
      if (generationTask?.id) setDismissedGenerationId(generationTask.id);
      setGenerationTask(null);
      if (projectId) invalidateProjectTree(projectId, snapshotId);
      refreshData();
    } catch (err) {
      setError(
        err.response?.data?.message ||
          err.message ||
          "Failed to apply generated draft.",
      );
    } finally {
      setApplyingDraft(false);
    }
  };

  const handleFillMissing = async (draft) => {
    setFillingDraft(true);
    setError(null);
    try {
      setGenerationTask(
        await fillMissingSystemTests(snapshotId, draft.aiTestId),
      );
    } catch (err) {
      const response = err.response?.data;
      if (response?.code === "GENERATION_IN_PROGRESS" && response.data) {
        setGenerationTask(response.data);
      } else {
        setError(
          response?.message ||
            err.message ||
            "Failed to generate missing tests.",
        );
      }
    } finally {
      setFillingDraft(false);
    }
  };

  const isAiSystemDraftScenario = (sc) => {
    if (!sc) return false;
    const upper = String(sc.origin || "").toUpperCase();
    return Boolean(
      sc.stagedTemp ||
      upper.startsWith("AI") ||
      String(sc.id || "").startsWith("ai::"),
    );
  };

  // Delete single or multiple scenarios without touching main repository spec files on disk
  const handleDeleteScenariosBatch = async (entries = []) => {
    if (!snapshotId || !Array.isArray(entries) || entries.length === 0) return;
    setError(null);

    const draftTitlesToRemove = [];
    const stagedAddItems = [];
    const projectItemsToHide = [];

    for (const entry of entries) {
      const sc = entry?.scenario || entry?.sc;
      const group = entry?.group;
      if (!sc) continue;
      const testFile = sc.testFile || group?.filePath;
      const testName = sc.title || sc.testName;
      if (!testFile || !testName) continue;

      if (
        sc.stagedTemp ||
        String(sc.origin || "").toUpperCase() === "STAGED_ADD"
      ) {
        stagedAddItems.push({ sc, testFile, testName });
      } else if (isAiSystemDraftScenario(sc)) {
        const draftPaths = new Set(
          [
            latestDraft?.filePath,
            ...(Array.isArray(latestDraft?.files)
              ? latestDraft.files.map((f) => f?.filePath)
              : []),
          ]
            .map((p) => normalizeSpecPath(p))
            .filter(Boolean),
        );
        const matchesActiveDraft =
          latestDraft?.aiTestId &&
          (draftPaths.size === 0 ||
            draftPaths.has(normalizeSpecPath(testFile)) ||
            String(sc.id || "").startsWith("ai::"));
        if (matchesActiveDraft) {
          draftTitlesToRemove.push(testName);
        } else {
          projectItemsToHide.push({ sc, testFile, testName });
        }
      } else {
        projectItemsToHide.push({ sc, testFile, testName });
      }
    }

    if (stagedAddItems.length > 0) {
      setPendingSystemOps((prev) => {
        let next = prev;
        for (const item of stagedAddItems) {
          next = stageDeleteOp(next, {
            key: item.sc.id || `${item.testFile}::${item.testName}`,
            id: item.sc.id,
            testFile: item.testFile,
            testName: item.testName,
            title: item.testName,
          });
        }
        return next;
      });
    }

    if (draftTitlesToRemove.length > 0 && latestDraft?.aiTestId) {
      try {
        await systemEvidenceRequest(
          snapshotId,
          `generation-drafts/${latestDraft.aiTestId}/remove-scenarios`,
          {
            method: "POST",
            data: { titles: draftTitlesToRemove },
          },
        );
        refreshData();
      } catch (err) {
        setError(
          err.response?.data?.message ||
            err.message ||
            "Failed to delete AI draft scenarios.",
        );
        return;
      }
    }

    if (projectItemsToHide.length > 0) {
      setHiddenSystemTests((prev) =>
        hideProjectTestEntries(
          prev,
          projectItemsToHide.map((item) => ({
            key: item.sc.id || `${item.testFile}::${item.testName}`,
            id: item.sc.id,
            testFile: item.testFile,
            testName: item.testName,
            title: item.testName,
          })),
        ),
      );
    }

    const aiRemovedCount = draftTitlesToRemove.length + stagedAddItems.length;
    if (aiRemovedCount > 0 && projectItemsToHide.length === 0) {
      setNotice(
        `Removed ${aiRemovedCount} AI-generated system test scenario${aiRemovedCount === 1 ? "" : "s"}.`,
      );
    } else if (projectItemsToHide.length > 0) {
      setNotice(
        `Removed ${projectItemsToHide.length} project test${projectItemsToHide.length === 1 ? "" : "s"} from draft view (main spec files untouched; Rescan E2E to restore).`,
      );
    }
  };

  const handleDeleteScenario = async (sc, group) => {
    await handleDeleteScenariosBatch([{ sc, group }]);
  };

  const handleDeleteSelectedScenarios = (entries = [], meta = {}) => {
    if (!entries.length) return;
    setPendingConfirmAction({
      kind: "delete-bulk",
      items: entries,
      isProjectOnly: Boolean(meta?.isProjectOnly),
      protectedCount: Number(meta?.protectedCount || 0),
    });
  };

  // AI Fix single failing scenario
  const handleAIFixScenario = async (sc, group) => {
    const testFile = sc.testFile || group?.filePath;
    const testName = sc.title || sc.testName;
    if (!snapshotId || !testFile || !testName) return;

    const key = `${testFile}::${testName}`;
    setFixingTarget(key);
    setError(null);
    try {
      const failureMessage = Array.isArray(sc.failureMessages)
        ? sc.failureMessages.join("\n")
        : sc.failureMessages || sc.failureSummary || "System test failed";

      await aiFixSystemTestCaseApi(snapshotId, {
        testFile,
        testName,
        failureMessage,
        failureStep:
          sc.failureBreakpoint?.action || sc.failureBreakpoint?.url || "",
        runner: activeFramework,
      });

      window.dispatchEvent(new CustomEvent("covai:ai-usage-updated"));
      setNotice(
        `AI Fix patched "${testName}" in ${testFile}. Click Run to re-verify.`,
      );
      if (projectId) invalidateProjectTree(projectId, snapshotId);
      refreshData();
    } catch (err) {
      setError(
        err.response?.data?.message ||
          err.message ||
          "AI Fix failed for this scenario.",
      );
    } finally {
      setFixingTarget(null);
    }
  };

  const entryState = systemTestEntryState({
    discovery: frameworksData,
    error: discoveryError,
    activeJob: runningTests || !!activeJobId,
  });
  const draftScenarioCount = useMemo(() => {
    if (!latestDraft) return 0;
    const files =
      Array.isArray(latestDraft.files) && latestDraft.files.length
        ? latestDraft.files
        : [latestDraft];
    return (
      latestDraft.scenarioCount ??
      latestDraft.scenariosCount ??
      files.reduce(
        (count, file) =>
          count +
          (file.scenarios?.length ||
            extractDraftTitlesFromCode(file.content || file.code || "").length),
        0,
      )
    );
  }, [latestDraft]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(timer);
  }, [notice]);

  if (showPrintableReport && workspace.assessment) {
    return (
      <SystemTestReportView
        assessment={workspace.assessment}
        snapshotId={snapshotId}
        onBack={() => setShowPrintableReport(false)}
      />
    );
  }

  const workspaceLoading =
    loading || snapshotPreparing || entryState === "loading";

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--color-bg)] font-sans text-[var(--color-text)] select-text">
      {/* ── 1. HEADER BAR + TELEMETRY STRIP + TAB BAR (aligned with Unit & Integration) ── */}
      <header className="shrink-0 bg-[var(--color-surface)] border-b border-[var(--color-border)] z-20 min-w-0 relative">
        {(workspaceLoading || syncingCatalog) && (
          <div className="absolute top-0 left-0 right-0 h-0.5 bg-[var(--color-surface-secondary)] overflow-hidden z-30">
            <div className="h-full bg-[var(--color-text-muted)]/60 animate-pulse w-full" />
          </div>
        )}
        <div className="px-5 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5 min-w-0">
            <div className="w-7 h-7 rounded-md bg-[var(--color-surface-secondary)] border border-[var(--color-border)] flex items-center justify-center text-[var(--color-primary)] shrink-0">
              <ShieldCheck size={15} />
            </div>
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <h1 className="m-0 text-sm font-semibold tracking-tight text-[var(--color-text)]">
                System Tests
              </h1>
              <div data-guide="sys-framework">
                <ProjectFrameworkBadge
                  frameworks={frameworksData?.frameworks || []}
                  loading={!frameworksData && workspaceLoading}
                />
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Run Mode Toggle: Watch Mode ON vs Pure Coverage Mode OFF */}
            <button
              type="button"
              aria-pressed={watchMode}
              onClick={() => handleWatchModeChange(!watchMode)}
              disabled={runningTests}
              title={
                watchMode
                  ? "Watch Mode ON: Streams live browser frames & slows actions for visual debugging. Click to switch to fast coverage mode."
                  : "Coverage Mode (Watch OFF): Runs System Tests at full speed to measure code coverage. Click to enable Watch Mode."
              }
              className={
                watchMode ? TEST_UI.btnSecondaryActive : TEST_UI.btnSecondary
              }
            >
              <Eye
                size={13}
                className={
                  watchMode
                    ? "text-[var(--color-primary)]"
                    : "text-[var(--color-text-muted)]"
                }
              />
              <span>Watch Mode</span>
              <span
                className={`px-1.5 py-0.2 rounded text-[10px] font-mono font-semibold ${
                  watchMode
                    ? "bg-emerald-500/15 text-emerald-400 border border-emerald-500/25"
                    : "bg-[var(--color-bg)] text-[var(--color-text-muted)] border border-[var(--color-border)]"
                }`}
              >
                {watchMode ? "ON" : "OFF"}
              </span>
            </button>

            <button
              type="button"
              data-guide="sys-run"
              onClick={() => {
                if (selectedMatrixScope.titles.length > 0) {
                  handleRunTests({
                    selectedFiles: selectedMatrixScope.files,
                    selectedTitles: selectedMatrixScope.titles,
                    targetLabel: `${selectedMatrixScope.titles.length} selected scenario(s)`,
                    watch: watchMode,
                  });
                } else {
                  matrixRef.current?.selectAllGroups?.();
                  handleRunTests({ watch: watchMode });
                }
              }}
              disabled={
                !projectAccess.can("tests.run") ||
                runningTests ||
                (!frameworksData && workspaceLoading)
              }
              title={
                watchMode
                  ? "Run all user & AI System Tests in Live Watch Mode"
                  : "Run all user & AI System Tests cleanly to measure coverage"
              }
              className={TEST_UI.btnPrimary}
            >
              {runningTests ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <Play size={12} fill="currentColor" />
              )}
              <span>
                {runningTests
                  ? typeof jobProgress?.progress === "number"
                    ? `Running (${Math.max(0, Math.min(100, Math.round(jobProgress.progress)))}%)...`
                    : "Running..."
                  : watchMode
                    ? "Run Watch"
                    : "Run Coverage"}
              </span>
            </button>

            {projectAccess.can("ai.use") && (
              <button
                type="button"
                onClick={() => openGenerator("generate")}
                disabled={runningTests}
                title="Generate System Tests with AI"
                className={TEST_UI.btnSecondary}
              >
                <FilePlus2 size={13} />
                <span>Generate Tests</span>
              </button>
            )}

            <button
              type="button"
              aria-label="Headed browser"
              aria-pressed={headedMode}
              title="Run Playwright with visible OS browser window"
              className={
                headedMode ? TEST_UI.btnSecondaryActive : TEST_UI.btnSecondary
              }
              onClick={() => setHeadedMode((v) => !v)}
            >
              <Monitor
                size={13}
                className={headedMode ? "text-[var(--color-primary)]" : ""}
              />
              <span className="hidden lg:inline">Headed</span>
            </button>

            <button
              type="button"
              data-guide="sys-setup"
              aria-label="Test setup"
              title="Configure System Test environment & external keys"
              className={`relative ${TEST_UI.btnSecondary}`}
              onClick={() => setSetupOpen(true)}
            >
              <SlidersHorizontal size={13} />
              <span className="hidden lg:inline">Setup</span>
              {setupReport?.issues?.length > 0 && (
                <span
                  className="absolute top-1 right-1 size-1.5 rounded-full bg-rose-400"
                  aria-hidden="true"
                />
              )}
            </button>

            <button
              type="button"
              data-guide="sys-history"
              aria-label="History"
              title="System test suite version history"
              className={TEST_UI.btnSecondary}
              onClick={() => setHistoryOpen(true)}
            >
              <Clock size={13} />
              <span className="hidden lg:inline">History</span>
            </button>

            <button
              type="button"
              aria-label="Refresh"
              title="Refresh system test data"
              onClick={() => refreshData()}
              disabled={loading || runningTests}
              className={TEST_UI.btnSecondary}
            >
              <RefreshCw size={13} className={loading ? "animate-spin" : ""} />
            </button>
          </div>
        </div>

        {/* ── 2. UNIFIED TELEMETRY STRIP ── */}
        <div
          data-guide="sys-telemetry"
          className="px-5 py-3 border-t border-[var(--color-border)] bg-[var(--color-bg)]/60"
        >
          <SystemKpiCards
            telemetry={telemetry}
            summary={summaryData}
            loading={workspaceLoading}
            onOpenReport={() => setActiveTab("report")}
          />
        </div>

        {/* ── 3. TAB NAVIGATION BAR ── */}
        <div className="px-5 border-t border-[var(--color-border)] bg-[var(--color-surface)] flex items-center justify-between gap-3">
          <nav
            data-guide="sys-tabs"
            aria-label="System test views"
            className="flex items-center gap-5 text-xs"
          >
            {[
              {
                id: "matrix",
                label: "Screens & Tests Matrix",
                icon: FileCheck,
                badge: specGroups.length,
              },
              {
                id: "live",
                label: "Live Run",
                icon: Eye,
                liveDot: runningTests,
              },
              {
                id: "report",
                label: "Executive Report",
                icon: BarChart3,
                badge:
                  telemetry.failedScenarios > 0
                    ? `${telemetry.failedScenarios} failed`
                    : null,
                isFail: telemetry.failedScenarios > 0,
              },
            ].map(({ id, label, icon: Icon, badge, liveDot, isFail }) => {
              const isActive = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setActiveTab(id)}
                  aria-pressed={isActive}
                  className={`${TEST_UI.tabBase} ${isActive ? TEST_UI.tabActive : TEST_UI.tabInactive}`}
                >
                  <Icon
                    size={13}
                    className={
                      isActive
                        ? "text-[var(--color-text)]"
                        : "text-[var(--color-text-muted)]"
                    }
                  />
                  <span>{label}</span>
                  {liveDot && (
                    <span
                      className="size-2 animate-pulse rounded-full bg-emerald-500"
                      aria-label="Tests running"
                    />
                  )}
                  {badge != null && (
                    <span
                      className={
                        isFail ? TEST_UI.badgeFail : TEST_UI.badgeNeutral
                      }
                    >
                      {badge}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          {(workspaceLoading || syncingCatalog) && !jobProgress && (
            <div className="flex min-w-0 items-center gap-2 py-1 text-[11px] font-mono text-[var(--color-text-muted)]">
              <RefreshCw size={11} className="shrink-0 animate-spin" />
              <span>
                {syncingCatalog
                  ? "Syncing screens..."
                  : "Loading system data..."}
              </span>
            </div>
          )}

          {jobProgress && (
            <div className="flex min-w-0 max-w-full items-center gap-2 py-1 text-[11px] font-mono text-[var(--color-text-secondary)]">
              <Loader2
                size={12}
                className="shrink-0 animate-spin text-[var(--color-primary)]"
              />
              <span className="max-w-[320px] truncate">
                {jobProgress.stage}: {jobProgress.message} (
                {jobProgress.progress ?? 0}%)
              </span>
            </div>
          )}
        </div>
      </header>

      <main className="min-h-0 min-w-0 flex-1 overflow-y-auto px-5 py-4 space-y-4">
        {snapshotPreparing && (
          <span role="status" className="sr-only">
            Preparing imported snapshot…
          </span>
        )}
        {runningTests && jobProgress && activeTab !== "live" && (
          <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <Loader2
                  size={15}
                  className="animate-spin text-[var(--color-primary)]"
                />
                <div>
                  <div className="text-xs font-semibold text-[var(--color-text)]">
                    {watchMode
                      ? "Running System Tests (Watch Mode)..."
                      : "Running System Test Coverage Analysis..."}
                  </div>
                  <div className="text-[11px] font-mono text-[var(--color-text-muted)]">
                    {jobProgress.stage}: {jobProgress.message} (
                    {Math.max(
                      5,
                      Math.min(100, Math.round(jobProgress.progress ?? 5)),
                    )}
                    %)
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setActiveTab("live")}
                  className={TEST_UI.btnSecondary}
                >
                  <Eye size={12} />
                  <span>Live View</span>
                </button>
                {activeJobId && (
                  <button
                    type="button"
                    onClick={() => cancelJobApi(activeJobId).catch(() => {})}
                    className="px-2.5 py-1 rounded border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20 text-[11px] text-rose-400 cursor-pointer"
                  >
                    Cancel
                  </button>
                )}
              </div>
            </div>
            <div className="h-1.5 rounded-sm bg-[var(--color-surface-secondary)] overflow-hidden">
              <div
                className="h-full bg-[var(--color-primary)] transition-all duration-300"
                style={{
                  width: `${Math.max(5, Math.min(100, jobProgress.progress ?? 5))}%`,
                }}
              />
            </div>
          </div>
        )}
        <SystemNoticeSlot
          generation={{
            task:
              generationTask?.state && generationTask.state !== "SUCCEEDED"
                ? generationTask
                : null,
            dismissedId: dismissedGenerationId,
            onCancel: () => cancelGenerationRef.current?.(),
            onReview: () => setGeneratorView("review"),
            onRetry: () => setGeneratorView("generate"),
            onDismiss: () => setDismissedGenerationId(generationTask.id),
          }}
          error={{
            message: error || discoveryError,
            messageOnly: error === NO_RUNNABLE_TESTS,
            primaryAction:
              error === NO_RUNNABLE_TESTS && projectAccess.can("ai.use") ? (
                <button
                  type="button"
                  onClick={() => openGenerator("generate")}
                  className={TEST_UI.btnPrimary}
                >
                  Generate tests
                </button>
              ) : null,
            onDismiss: () => {
              setError(null);
              setDiscoveryError(null);
            },
            onOpenLogs:
              error === NO_RUNNABLE_TESTS
                ? undefined
                : () => openFloatingJobQueue({ domain: "system" }),
            onOpenSetup: () => setSetupOpen(true),
          }}
          draft={{
            latest: activeTab === "matrix" ? latestDraft : null,
            count: draftScenarioCount,
            applying: applyingDraft,
            onApply: handleApplyDraft,
            canUseAi:
              projectAccess.can("ai.use") &&
              projectAccess.can("evidence.approve"),
            filling: fillingDraft,
            onFillMissing: handleFillMissing,
          }}
          external={{
            setup: setupReport,
            summary: summaryData,
            onOpenSetup: openExternalSetup,
            onRunTests: () => handleRunTests(),
            running: runningTests,
          }}
        />
        <SystemNoticeToast message={notice} onDismiss={() => setNotice(null)} />

        {activeTab === "matrix" && (
          <div data-guide="sys-matrix">
            <SystemSpecMatrixTable
              ref={matrixRef}
              key={snapshotId || "system"}
              snapshotId={snapshotId}
              specGroups={specGroups}
              e2eDiscovery={catalogData?.e2eDiscovery || null}
              loading={workspaceLoading || syncingCatalog}
              syncingCatalog={syncingCatalog}
              runningTarget={runningTarget}
              fixingTarget={fixingTarget}
              deletingTarget={deletingTarget}
              canRunTests={
                !projectAccess.access || projectAccess.can("tests.run")
              }
              canEditTests={
                !projectAccess.access ||
                projectAccess.can("files.write") ||
                projectAccess.can("tests.run")
              }
              canUseAi={!projectAccess.access || projectAccess.can("ai.use")}
              onSyncCatalog={handleSyncCatalog}
              onGenerateAll={() =>
                openGenerator({
                  initialView: "generate",
                  initialRoutes: ["/"],
                })
              }
              onGenerateSelected={(selectedItems) => {
                const selectedRoutes = Array.from(
                  new Set(
                    (selectedItems || [])
                      .flatMap((item) =>
                        typeof item === "string"
                          ? []
                          : [item?.targetRoute, ...(item?.routes || [])],
                      )
                      .filter(
                        (r) => typeof r === "string" && r.startsWith("/"),
                      ),
                  ),
                );
                openGenerator({
                  initialView: "generate",
                  initialRoutes:
                    selectedRoutes.length > 0 ? selectedRoutes : ["/"],
                });
              }}
              onGenerateForTarget={(group) =>
                openGenerator({
                  initialView: "generate",
                  initialRoutes: [
                    group?.targetRoute || group?.routes?.[0] || "/",
                  ],
                })
              }
              onRunSelectedFiles={(selectedItems) => {
                const groups = (selectedItems || []).filter(
                  (item) => typeof item === "object",
                );
                if (groups.length > 0) {
                  const runnable = groups.flatMap((g) => g.scenarios || []);
                  if (runnable.length === 0) {
                    setError(
                      "Selected screen(s) have no test scenarios yet. Add or generate tests first.",
                    );
                    return;
                  }
                  const files = [
                    ...new Set(
                      runnable.map((sc) => sc.testFile).filter(Boolean),
                    ),
                  ];
                  const titles = runnable
                    .map((sc) => sc.title || sc.testName)
                    .filter(Boolean);
                  handleRunTests({
                    selectedFiles: files,
                    selectedTitles: titles,
                    targetLabel: `${groups.length} screen(s) · ${titles.length} test(s)`,
                  });
                  return;
                }
                const files = (selectedItems || []).filter(
                  (item) => typeof item === "string",
                );
                handleRunTests({
                  selectedFiles: files,
                  targetLabel: `${files.length} specs`,
                });
              }}
              onRunSelectedScenarios={(scenarios) =>
                handleRunTests({
                  selectedFiles: [
                    ...new Set(
                      scenarios
                        .map((s) => s.testFile || s.filePath)
                        .filter(Boolean),
                    ),
                  ],
                  selectedTitles: scenarios
                    .map((s) => s.title || s.testName)
                    .filter(Boolean),
                  targetLabel: `${scenarios.length} scenario(s)`,
                })
              }
              onRunSpecFile={(group) => {
                if (group.isScreenRow) {
                  const files = [
                    ...new Set(
                      (group.scenarios || [])
                        .map((s) => s.testFile)
                        .filter(Boolean),
                    ),
                  ];
                  const titles = (group.scenarios || [])
                    .map((s) => s.title || s.testName)
                    .filter(Boolean);
                  if (files.length === 0) {
                    setError(
                      "This screen has no runnable test scenarios yet. Generate tests first.",
                    );
                    return;
                  }
                  handleRunTests({
                    selectedFiles: files,
                    selectedTitles: titles,
                    targetLabel: `${group.screenName || group.displayName} (${titles.length} test(s))`,
                  });
                  return;
                }
                handleRunTests({
                  onlyFile: group.filePath,
                  targetLabel: group.filePath,
                });
              }}
              onRunScenario={(sc, group) =>
                handleRunTests({
                  onlyFile: sc.testFile || group.filePath,
                  selectedTitles: [sc.title || sc.testName],
                  targetLabel: sc.title || sc.testName,
                })
              }
              onOpenAddTest={(group) => {
                const slug =
                  String(
                    group?.screenName ||
                      group?.displayName ||
                      group?.targetRoute ||
                      "user-flow",
                  )
                    .toLowerCase()
                    .replace(/[^a-z0-9]+/g, "-")
                    .replace(/^-+|-+$/g, "") || "user-flow";
                const fallbackSpec =
                  activeFramework === "cypress"
                    ? `cypress/e2e/${slug}.cy.js`
                    : `tests/e2e/${slug}.spec.js`;
                setEditorModal({
                  open: true,
                  mode: "add",
                  defaultTestFile: group?.isScreenRow
                    ? group.specFiles?.[0] || fallbackSpec
                    : group?.filePath || fallbackSpec,
                  scenario: null,
                  targetRoute: group?.targetRoute || group?.routes?.[0] || null,
                  screenKey: group?.key || null,
                });
              }}
              onOpenEditScenario={(sc, group) =>
                setEditorModal({
                  open: true,
                  mode: "edit",
                  defaultTestFile: sc.testFile || group?.filePath || "",
                  scenario: sc,
                })
              }
              onDeleteScenario={(sc, group) =>
                setPendingConfirmAction({
                  kind: "delete",
                  sc,
                  group,
                  isProjectOnly: !isAiSystemDraftScenario(sc),
                })
              }
              onDeleteSelectedScenarios={handleDeleteSelectedScenarios}
              onAIFixScenario={handleAIFixScenario}
              onInspectScenario={(sc) => setInspectedScenario(sc)}
              onOpenSpecFile={(filePath) => onOpenFile?.(filePath)}
              pendingOpsCount={pendingOpsCount}
              isApplyingPending={isApplyingPending}
              onApplyPendingChanges={() =>
                flushPendingSystemOps({ reload: true })
              }
              onDiscardPendingChanges={() =>
                setPendingConfirmAction({ kind: "discard" })
              }
              pendingDraftCount={draftScenarioCount}
              canApplyDraft={Boolean(
                latestDraft &&
                (String(latestDraft.generationMode || "").toUpperCase() !==
                  "FAST_DRAFT" ||
                  String(
                    latestDraft.runtimeVerification?.status || "",
                  ).toUpperCase() === "PASSED"),
              )}
              applyingDraft={applyingDraft}
              onApplyDraft={() => handleApplyDraft(latestDraft)}
              onSelectionChange={setSelectedMatrixScope}
            />
          </div>
        )}

        {activeTab === "live" && (
          <SystemTestLiveRun
            projectId={projectId}
            snapshotId={snapshotId}
            activeJobId={activeJobId}
            initialAssessmentId={
              runningTests && !activeJobId
                ? null
                : activeAssessmentId ||
                  (!activeJobId && completedJob?.snapshotId !== snapshotId
                    ? workspace.assessment?.id
                    : null)
            }
            completedJob={
              completedJob?.snapshotId === snapshotId && !runningTests
                ? completedJob
                : null
            }
            jobExecuting={jobProgress?.executing}
            specGroups={specGroups}
            runningTests={runningTests}
            isWatchRun={activeRunWatch}
            watchMode={watchMode}
            onWatchModeChange={handleWatchModeChange}
            watchRecording={watchRecording}
            onWatchRecordingChange={setWatchRecording}
            selectedRunScope={selectedMatrixScope}
            plannedScenarios={activePlannedScenarios}
            onRunSelectedSuite={() => {
              handleWatchModeChange(true);
              if (selectedMatrixScope.titles.length > 0) {
                handleRunTests({
                  selectedFiles: selectedMatrixScope.files,
                  selectedTitles: selectedMatrixScope.titles,
                  targetLabel: `${selectedMatrixScope.titles.length} selected scenario(s)`,
                  watch: true,
                });
              } else {
                handleRunTests({ watch: true });
              }
            }}
            onRunAllSuite={() => {
              handleWatchModeChange(true);
              handleRunTests({ watch: true });
            }}
            onRunScenario={(sc, group) => {
              handleWatchModeChange(true);
              handleRunTests({
                onlyFile: sc.testFile || group?.filePath,
                selectedTitles: [sc.title || sc.testName],
                targetLabel: sc.title || sc.testName,
                watch: true,
              });
            }}
          />
        )}

        {activeTab === "report" && (
          <SystemReportEmbed
            snapshotId={snapshotId}
            assessment={workspace.assessment}
            specGroups={specGroups}
            executedTestFiles={executedTestFiles}
            summary={summaryData}
            telemetry={telemetry}
            hasRun={telemetry.hasRun}
            canUseAi={projectAccess.can("ai.use")}
            canRunTests={projectAccess.can("tests.run")}
            fixingTarget={fixingTarget}
            isRunning={runningTests}
            onRunCoverage={() => handleRunTests()}
            onOpenFullReport={() => setShowPrintableReport(true)}
            onAIFixScenario={handleAIFixScenario}
            onInspectScenario={(sc) => setInspectedScenario(sc)}
            onRunScenario={(sc, group) =>
              handleRunTests({
                onlyFile: sc.testFile || group.filePath,
                selectedTitles: [sc.title || sc.testName],
                targetLabel: sc.title || sc.testName,
              })
            }
          />
        )}
      </main>

      {/* ── MODALS & DRAWERS ── */}
      <SystemTestCaseEditorModal
        isOpen={editorModal.open}
        onClose={() =>
          setEditorModal({
            open: false,
            mode: "edit",
            defaultTestFile: "",
            scenario: null,
          })
        }
        mode={editorModal.mode}
        snapshotId={snapshotId}
        defaultTestFile={editorModal.defaultTestFile}
        scenario={editorModal.scenario}
        framework={activeFramework}
        onSaved={(payload) => {
          const {
            testFile,
            testName,
            runAfterSave,
            staged,
            mode,
            originalTestName,
            code,
            framework: fw,
          } = payload || {};
          if (staged) {
            const resolvedTitle = extractBlockTitle(
              code,
              testName || "Scenario",
            );
            const nextOps =
              mode === "add"
                ? stageAddOp(pendingSystemOps, {
                    testFile,
                    testName: resolvedTitle,
                    title: resolvedTitle,
                    code,
                    framework: fw,
                    targetRoute: editorModal.targetRoute || null,
                    screenKey: editorModal.screenKey || null,
                  })
                : stageUpdateOp(pendingSystemOps, {
                    key: editorModal.scenario?.id,
                    id: editorModal.scenario?.id,
                    testFile,
                    originalTestName:
                      originalTestName || editorModal.scenario?.title,
                    testName: resolvedTitle,
                    title: resolvedTitle,
                    code,
                  });
            setPendingSystemOps(nextOps);
            if (runAfterSave && testFile) {
              void handleRunTests({
                selectedFiles: [testFile],
                selectedTitles: resolvedTitle ? [resolvedTitle] : undefined,
                targetLabel: resolvedTitle || testFile,
                watch: true,
                pendingOpsOverride: nextOps,
              });
            } else {
              setNotice(
                `Saved "${resolvedTitle}" in UI (Temp). Run to verify coverage or click Apply Changes to write to ${testFile}.`,
              );
            }
            return;
          }
          if (projectId) invalidateProjectTree(projectId, snapshotId);
          refreshData();
          if (runAfterSave && testFile) {
            void handleRunTests({
              onlyFile: testFile,
              selectedTitles: testName ? [testName] : undefined,
              targetLabel: testName || testFile,
            });
          } else {
            setNotice(`Saved "${testName}" in ${testFile}.`);
          }
        }}
      />

      {generatorView && !generationRunning && (
        <SystemTestGeneratorModal
          isOpen
          initialView={generatorView}
          initialRoutes={generatorInitialRoutes}
          discoveredRoutes={catalogData?.e2eDiscovery?.routes || []}
          onStarting={() => {
            setError(null);
            setNotice(null);
            setGenerationTask({
              id: "pending",
              state: "QUEUED",
              message: "Submitting test generation...",
              percent: 5,
              startedAt: new Date().toISOString(),
            });
            setGeneratorView(null);
          }}
          onStarted={setGenerationTask}
          onGenerationError={(message) => {
            setGenerationTask((prev) => (prev?.id === "pending" ? null : prev));
            setError(message);
          }}
          onOpenSetup={openExternalSetup}
          onClose={() => setGeneratorView(null)}
          snapshotId={snapshotId}
          projectId={projectId}
          initialFramework={activeFramework}
          frameworksData={frameworksData}
          executionMode={executionMode}
          onSuccess={() => {
            if (generationTask?.id) setDismissedGenerationId(generationTask.id);
            if (projectId) invalidateProjectTree(projectId, snapshotId);
            refreshData();
          }}
        />
      )}

      {inspectedScenario && (
        <SystemTestBreakpointModal
          isOpen={Boolean(inspectedScenario)}
          onClose={() => setInspectedScenario(null)}
          scenario={inspectedScenario}
          snapshotId={snapshotId}
          onOpenEditor={(filePath) => {
            setInspectedScenario(null);
            onOpenFile?.(filePath);
          }}
        />
      )}

      {setupOpen && (
        <SystemTestSetupDialog
          focusServiceId={focusServiceId}
          projectId={projectId}
          snapshotId={snapshotId}
          pendingRunActive={pendingRunSetupActive}
          onClose={() => {
            pendingRunRef.current = null;
            setPendingRunSetupActive(false);
            setFocusServiceId(undefined);
            setSetupOpen(false);
            if (snapshotId) {
              systemEvidenceRequest(snapshotId, "setup")
                .then(setSetupReport)
                .catch((err) =>
                  console.warn(
                    "[SystemTest] Setup status unavailable:",
                    err?.message || err,
                  ),
                );
            }
          }}
          onChanged={refreshData}
          onStatus={setSetupReport}
          onReady={() => {
            const pending = pendingRunRef.current;
            if (!pending) return; // opened manually (e.g. Add key / Test setup): keep the dialog open
            pendingRunRef.current = null;
            setPendingRunSetupActive(false);
            setFocusServiceId(undefined);
            setSetupOpen(false);
            void handleRunTests({ ...pending, skipEnvCheck: true });
          }}
          onContinueRun={() => {
            const pending = pendingRunRef.current;
            pendingRunRef.current = null;
            setPendingRunSetupActive(false);
            setFocusServiceId(undefined);
            setSetupOpen(false);
            if (pending) {
              void handleRunTests({ ...pending, skipEnvCheck: true });
            }
          }}
          runtimeMessage={error}
          onGenerate={() => {
            if (generationRunning) return;
            pendingRunRef.current = null;
            setPendingRunSetupActive(false);
            setFocusServiceId(undefined);
            setSetupOpen(false);
            openGenerator("generate");
          }}
        />
      )}

      {historyOpen && (
        <SystemTestVersionHistory
          projectId={projectId}
          snapshotId={snapshotId}
          executionMode={executionMode}
          onClose={() => setHistoryOpen(false)}
          onChanged={() => {
            if (projectId) invalidateProjectTree(projectId, snapshotId);
            refreshData();
          }}
          onCheck={(data) => {
            if (data?.jobId) {
              activeJobRef.current = data.jobId;
              setActiveJobId(data.jobId);
              if (data?.id) setActiveAssessmentId(data.id);
              setRunningTests(true);
              setActiveTab("live");
            }
          }}
        />
      )}
      <ConfirmDialog
        isOpen={Boolean(pendingConfirmAction)}
        onClose={() => setPendingConfirmAction(null)}
        onConfirm={async () => {
          if (!pendingConfirmAction) return;
          if (pendingConfirmAction.kind === "delete") {
            await handleDeleteScenario(
              pendingConfirmAction.sc,
              pendingConfirmAction.group,
            );
          } else if (pendingConfirmAction.kind === "delete-bulk") {
            const deletedItems = pendingConfirmAction.items || [];
            await handleDeleteScenariosBatch(deletedItems);
            if (
              !pendingConfirmAction.isProjectOnly &&
              Number(pendingConfirmAction.protectedCount || 0) > 0
            ) {
              matrixRef.current?.pruneSelection?.(deletedItems);
            } else {
              matrixRef.current?.clearSelection?.();
            }
          } else if (pendingConfirmAction.kind === "discard") {
            const cleared = { deletes: [], updates: [], adds: [] };
            setPendingSystemOps(cleared);
            saveStagedOps("system", snapshotId, cleared);
            setNotice("Discarded temporary system test edits.");
          }
          setPendingConfirmAction(null);
        }}
        title={
          pendingConfirmAction?.kind === "discard"
            ? "Discard Pending System Test Changes"
            : pendingConfirmAction?.kind === "delete-bulk"
              ? pendingConfirmAction.isProjectOnly
                ? `Remove ${pendingConfirmAction.items?.length || 0} Project Test${pendingConfirmAction.items?.length === 1 ? "" : "s"} from Draft`
                : `Delete ${pendingConfirmAction.items?.length || 0} System Test Scenarios`
              : pendingConfirmAction?.isProjectOnly
                ? "Remove Project Test from Draft"
                : "Delete System Test Scenario"
        }
        message={
          pendingConfirmAction?.kind === "discard"
            ? `Discard ${pendingOpsCount} staged system test ${pendingOpsCount === 1 ? "change" : "changes"}? This cannot be undone.`
            : pendingConfirmAction?.kind === "delete-bulk"
              ? pendingConfirmAction.isProjectOnly
                ? `Hide ${pendingConfirmAction.items?.length || 0} existing project system test${pendingConfirmAction.items?.length === 1 ? "" : "s"} from this workspace draft? Main repository spec files will NOT be modified and will reappear on Rescan.`
                : `Delete ${pendingConfirmAction.items?.length || 0} AI-generated system test scenario${pendingConfirmAction.items?.length === 1 ? "" : "s"}? Existing project tests will be kept${pendingConfirmAction.protectedCount ? ` (${pendingConfirmAction.protectedCount} project test${pendingConfirmAction.protectedCount === 1 ? "" : "s"} excluded)` : ""}.`
              : pendingConfirmAction?.isProjectOnly
                ? "Hide this existing project system test from the workspace draft? Main repository spec files will NOT be modified and will reappear on Rescan."
                : "Delete this AI-generated system test scenario?"
        }
        confirmText={
          pendingConfirmAction?.kind === "discard"
            ? "Discard Changes"
            : "Delete"
        }
        variant="danger"
      >
        {pendingConfirmAction?.kind === "delete" && pendingConfirmAction.sc && (
          <div className="px-3 py-2 rounded-md bg-[var(--color-bg)] border border-[var(--color-border)] font-mono text-xs text-[var(--color-text-secondary)] break-all">
            {pendingConfirmAction.sc.title || pendingConfirmAction.sc.testName}
          </div>
        )}
      </ConfirmDialog>
    </div>
  );
}

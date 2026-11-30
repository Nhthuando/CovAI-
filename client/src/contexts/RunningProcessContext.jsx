import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from "react";
import { getJobDetailApi } from "../services/job.service.js";
import { invalidateCoverageQueries } from "../hooks/useCoverageQuery.js";

// Provider and consumers can briefly hold different module versions during HMR.
// Preserve the Context identity so existing providers still satisfy new hooks.
const RunningProcessContext = import.meta.hot?.data.runningProcessContext || createContext(null);
if (import.meta.hot) import.meta.hot.data.runningProcessContext = RunningProcessContext;

const STORAGE_KEY = "covai_running_processes";
const SUGGESTIONS_STORAGE_PREFIX = "covai_snapshot_suggestions_";
const VERSIONS_STORAGE_PREFIX = "covai_unit_test_versions_";

const initialProcesses = {
  analysis: {
    isRunning: false,
    jobId: null,
    snapshotId: null,
    projectId: null,
    type: "unit",
    progress: 0,
    step: "",
    error: null,
    completedAt: null,
  },
  suggestion: {
    isGenerating: false,
    jobId: null,
    snapshotId: null,
    projectId: null,
    type: "unit",
    totalFiles: 0,
    completedFiles: 0,
    currentFile: "",
    message: "",
    completedAt: null,
    completedMessage: null,
  },
  bulkApply: {
    isApplying: false,
    jobId: null,
    snapshotId: null,
    projectId: null,
    type: "unit",
    totalCount: 0,
    totalFiles: 0,
    totalSugs: 0,
    completedCount: 0,
    currentFile: "",
    stats: "Applying...",
    progressPct: null,
    phase: "",
    step: "",
    completedAt: null,
    result: null,
  },
};

function loadStoredProcesses(sessionUserId) {
  try {
    const raw = sessionStorage.getItem(`${STORAGE_KEY}_${sessionUserId || "anonymous"}`);
    if (!raw) return initialProcesses;
    const parsed = JSON.parse(raw);
    const loadedAnalysis = { ...initialProcesses.analysis, ...(parsed.analysis || {}) };
    if (loadedAnalysis.isRunning && !loadedAnalysis.jobId) {
      loadedAnalysis.isRunning = false;
    }
    const loadedSuggestion = { ...initialProcesses.suggestion, ...(parsed.suggestion || {}) };
    // Only reset if there is no server-backed jobId
    if (loadedSuggestion.isGenerating && !loadedSuggestion.jobId) {
      loadedSuggestion.isGenerating = false;
    }
    const loadedBulkApply = { ...initialProcesses.bulkApply, ...(parsed.bulkApply || {}) };
    if (loadedBulkApply.isApplying && !loadedBulkApply.jobId) {
      loadedBulkApply.isApplying = false;
    }

    // Expire completedAt older than 4 seconds so finished items don't resurrect on refresh
    const now = Date.now();
    if (loadedAnalysis.completedAt && now - loadedAnalysis.completedAt > 4000) {
      loadedAnalysis.completedAt = null;
    }
    if (loadedSuggestion.completedAt && now - loadedSuggestion.completedAt > 4000) {
      loadedSuggestion.completedAt = null;
      loadedSuggestion.completedMessage = null;
    }
    if (loadedBulkApply.completedAt && now - loadedBulkApply.completedAt > 4000) {
      loadedBulkApply.completedAt = null;
    }

    return {
      analysis: loadedAnalysis,
      suggestion: loadedSuggestion,
      bulkApply: loadedBulkApply,
    };
  } catch (err) {
    console.warn("Failed to load stored running processes:", err);
    return initialProcesses;
  }
}

export function RunningProcessProvider({ children, sessionUserId }) {
  const [processes, setProcesses] = useState(() => loadStoredProcesses(sessionUserId));
  const suggestionsCacheRef = useRef({});
  const versionsCacheRef = useRef({});
  const pollingRef = useRef(null);
  const autoDismissTimersRef = useRef({});

  // Sync processes to sessionStorage
  useEffect(() => {
    try {
      sessionStorage.setItem(`${STORAGE_KEY}_${sessionUserId || "anonymous"}`, JSON.stringify(processes));
    } catch (_) { }
  }, [processes, sessionUserId]);

  // Clean dismiss of a single process or all processes
  const dismissProcess = useCallback((processKey) => {
    if (autoDismissTimersRef.current[processKey]) {
      clearTimeout(autoDismissTimersRef.current[processKey]);
      delete autoDismissTimersRef.current[processKey];
    }
    setProcesses((prev) => {
      if (!processKey || processKey === "all") {
        try {
          sessionStorage.removeItem(STORAGE_KEY);
        } catch (_) {}
        return initialProcesses;
      }
      if (!prev[processKey]) return prev;
      const updated = {
        ...prev,
        [processKey]: {
          ...initialProcesses[processKey],
        },
      };
      try {
        sessionStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
      } catch (_) {}
      return updated;
    });
  }, []);

  const dismissAll = useCallback(() => {
    Object.values(autoDismissTimersRef.current).forEach((t) => clearTimeout(t));
    autoDismissTimersRef.current = {};
    try {
      sessionStorage.removeItem(STORAGE_KEY);
    } catch (_) {}
    setProcesses(initialProcesses);
  }, []);

  // Schedule auto-dismiss for completed or failed states
  const scheduleAutoDismiss = useCallback((key, delayMs = 3500) => {
    if (autoDismissTimersRef.current[key]) {
      clearTimeout(autoDismissTimersRef.current[key]);
    }
    autoDismissTimersRef.current[key] = setTimeout(() => {
      dismissProcess(key);
      delete autoDismissTimersRef.current[key];
    }, delayMs);
  }, [dismissProcess]);

  // Clean processes when switching projects or navigating to /projects
  const clearOtherProjectProcesses = useCallback((currentProjectId) => {
    setProcesses((prev) => {
      let changed = false;
      const next = { ...prev };
      ["analysis", "suggestion", "bulkApply"].forEach((k) => {
        if (next[k]?.projectId) {
          if (!currentProjectId || next[k].projectId !== currentProjectId) {
            next[k] = { ...initialProcesses[k] };
            changed = true;
            if (autoDismissTimersRef.current[k]) {
              clearTimeout(autoDismissTimersRef.current[k]);
              delete autoDismissTimersRef.current[k];
            }
          }
        }
      });
      if (changed) {
        try {
          sessionStorage.setItem(STORAGE_KEY, JSON.stringify(next));
        } catch (_) {}
        return next;
      }
      return prev;
    });
  }, []);

  // Background poller for analysis job (runs across all pages and tabs)
  useEffect(() => {
    const { isRunning, jobId, snapshotId } = processes.analysis;
    if (!isRunning || !jobId) {
      if (pollingRef.current) {
        clearTimeout(pollingRef.current);
        pollingRef.current = null;
      }
      return;
    }

    let isDisposed = false;
    let consecutiveErrors = 0;

    const poll = async () => {
      if (isDisposed) return;
      try {
        const response = await getJobDetailApi(jobId, { summary: true });
        if (isDisposed) return;
        const job = response?.job;
        consecutiveErrors = 0;

        if (!job) {
          pollingRef.current = setTimeout(poll, 5000);
          return;
        }

        const prog = typeof job.progress === "number" ? job.progress : undefined;
        let stepDescription = processes.analysis.step;

        if (prog !== undefined && processes.analysis.type === "integration") {
          if (prog <= 25) stepDescription = "Preparing Supertest integration test suite...";
          else if (prog <= 70) stepDescription = "Executing HTTP route endpoints & assertions...";
          else if (prog < 100) stepDescription = "Calculating API integration coverage metrics...";
          else stepDescription = "Integration test execution completed!";
        } else if (prog !== undefined) {
          if (prog <= 20) stepDescription = "Preparing dependencies & isolated mock environment...";
          else if (prog <= 45) stepDescription = "Running Jest unit test suites & generating coverage...";
          else if (prog <= 65) stepDescription = "Running Vitest unit test suites & generating coverage...";
          else if (prog <= 85) stepDescription = "Merging multi-framework coverage & analyzing AST functions...";
          else if (prog < 100) stepDescription = "Saving analysis results & syncing data...";
          else stepDescription = "Analysis completed!";
        }

        if (job.status === "SUCCESS") {
          pollingRef.current = null;
          setProcesses((prev) => ({
            ...prev,
            analysis: {
              ...prev.analysis,
              isRunning: false,
              progress: 100,
              step: "Analysis completed successfully!",
              completedAt: Date.now(),
              error: null,
            },
          }));
          scheduleAutoDismiss("analysis", 3500);
          if (snapshotId) {
            invalidateCoverageQueries(snapshotId);
          }
          return;
        } else if (job.status === "CANCELED") {
          // A user-canceled job is not an error: drop the card silently.
          dismissProcess("analysis");
          return;
        }
        if (["FAILED", "CANCELED"].includes(job.status)) {
          pollingRef.current = null;
          setProcesses((prev) => ({
            ...prev,
            analysis: {
              ...prev.analysis,
              isRunning: false,
              error: job.errorMessage || job.error || `${job.status}: coverage analysis failed.`,
              completedAt: Date.now(),
            },
          }));
          scheduleAutoDismiss("analysis", 4500);
          return;
        } else if (prog !== undefined) {
          setProcesses((prev) => ({
            ...prev,
            analysis: {
              ...prev.analysis,
              progress: Math.max(prev.analysis.progress, prog),
              step: stepDescription,
            },
          }));
        }

        pollingRef.current = setTimeout(poll, 5000);
      } catch (err) {
        if (isDisposed) return;
        consecutiveErrors++;
        if (consecutiveErrors <= 2) {
          console.warn("[RunningProcess] Polling retry:", err.message || err);
        }
        const delay = consecutiveErrors > 5 ? 10000 : 5000;
        pollingRef.current = setTimeout(poll, delay);
      }
    };

    poll();

    return () => {
      isDisposed = true;
      if (pollingRef.current) {
        clearTimeout(pollingRef.current);
        pollingRef.current = null;
      }
    };
  }, [processes.analysis.isRunning, processes.analysis.jobId, processes.analysis.snapshotId, scheduleAutoDismiss, dismissProcess]);

  // Background poller for queued UNIT_TEST_SUGGEST job (survives project switches)
  useEffect(() => {
    const { isGenerating, jobId, snapshotId } = processes.suggestion;
    if (!isGenerating || !jobId) return;

    let isDisposed = false;
    let timer = null;

    const poll = async () => {
      if (isDisposed) return;
      try {
        const response = await getJobDetailApi(jobId, { summary: true });
        if (isDisposed) return;
        const job = response?.job;
        if (!job) {
          timer = setTimeout(poll, 5000);
          return;
        }
        if (job.status === "SUCCESS") {
          let parsed = null;
          try {
            const fullDetail = await getJobDetailApi(jobId);
            const fullJob = fullDetail?.job;
            parsed = fullJob?.result ?? (fullJob?.resultJson ? JSON.parse(fullJob.resultJson) : null);
          } catch (_) {}
          if (snapshotId && Array.isArray(parsed?.suggestions) && parsed.suggestions.length > 0) {
            const grouped = {};
            for (const sug of parsed.suggestions) {
              const key = sug.sourceFile || sug.filePath || (Array.isArray(sug.sourceFiles) ? sug.sourceFiles[0] : null);
              if (!key) continue;
              if (!grouped[key]) grouped[key] = [];
              grouped[key].push({
                ...sug,
                suggestionId: sug.suggestionId || sug.id || `${key}-sug-${grouped[key].length + 1}`,
              });
            }
            if (Object.keys(grouped).length > 0) {
              const existing = getSuggestions(snapshotId) || {};
              saveSuggestions(snapshotId, { ...existing, ...grouped });
            }
          }
          setProcesses((prev) => ({
            ...prev,
            suggestion: {
              ...prev.suggestion,
              isGenerating: false,
              completedAt: Date.now(),
              completedMessage: "✓ Generated inline test suggestions!",
            },
          }));
          scheduleAutoDismiss("suggestion", 3500);
          return;
        }
        if (job.status === "CANCELED") {
          // A user-canceled job is not an error: drop the card silently.
          dismissProcess("suggestion");
          return;
        }
        if (["FAILED", "CANCELED"].includes(job.status)) {
          setProcesses((prev) => ({
            ...prev,
            suggestion: {
              ...prev.suggestion,
              isGenerating: false,
              completedAt: Date.now(),
              completedMessage: job.errorMessage || `${job.status}: suggestion job failed.`,
            },
          }));
          scheduleAutoDismiss("suggestion", 4500);
          return;
        }
        timer = setTimeout(poll, 5000);
      } catch (_) {
        if (!isDisposed) timer = setTimeout(poll, 7000);
      }
    };

    poll();
    return () => {
      isDisposed = true;
      if (timer) clearTimeout(timer);
    };
  }, [processes.suggestion.isGenerating, processes.suggestion.jobId, processes.suggestion.snapshotId, scheduleAutoDismiss, dismissProcess]);

  // Background poller for queued UNIT_TEST_APPLY job (survives project switches)
  useEffect(() => {
    const { isApplying, jobId, snapshotId } = processes.bulkApply;
    if (!isApplying || !jobId) return;

    let isDisposed = false;
    let timer = null;

    const poll = async () => {
      if (isDisposed) return;
      try {
        const response = await getJobDetailApi(jobId, { summary: true });
        if (isDisposed) return;
        const job = response?.job;
        if (!job) {
          timer = setTimeout(poll, 5000);
          return;
        }
        if (job.status === "SUCCESS") {
          let parsed = null;
          try {
            const fullDetail = await getJobDetailApi(jobId);
            const fullJob = fullDetail?.job;
            parsed = fullJob?.result ?? (fullJob?.resultJson ? JSON.parse(fullJob.resultJson) : null);
          } catch (_) {}
          setProcesses((prev) => ({
            ...prev,
            bulkApply: {
              ...prev.bulkApply,
              isApplying: false,
              completedAt: Date.now(),
              result: parsed,
              progressPct: 100,
              stats: "Done",
              phase: "done",
              step: "✓ Successfully applied test suggestions!",
            },
          }));
          scheduleAutoDismiss("bulkApply", 3500);
          if (snapshotId) invalidateCoverageQueries(snapshotId);
          return;
        }
        if (job.status === "CANCELED") {
          // A user-canceled job is not an error: drop the card silently.
          dismissProcess("bulkApply");
          return;
        }
        if (["FAILED", "CANCELED"].includes(job.status)) {
          setProcesses((prev) => ({
            ...prev,
            bulkApply: {
              ...prev.bulkApply,
              isApplying: false,
              completedAt: Date.now(),
              progressPct: 100,
              phase: "error",
              step: job.errorMessage || `${job.status}: apply job failed.`,
            },
          }));
          scheduleAutoDismiss("bulkApply", 4500);
          return;
        }
        timer = setTimeout(poll, 5000);
      } catch (_) {
        if (!isDisposed) timer = setTimeout(poll, 7000);
      }
    };

    poll();
    return () => {
      isDisposed = true;
      if (timer) clearTimeout(timer);
    };
  }, [processes.bulkApply.isApplying, processes.bulkApply.jobId, processes.bulkApply.snapshotId, scheduleAutoDismiss, dismissProcess]);

  // Methods for Analysis Process
  const startAnalysis = useCallback(({ snapshotId, projectId, type = "unit", jobId = null, progress = null }) => {
    if (autoDismissTimersRef.current.analysis) {
      clearTimeout(autoDismissTimersRef.current.analysis);
      delete autoDismissTimersRef.current.analysis;
    }
    setProcesses((prev) => ({
      ...prev,
      analysis: {
        isRunning: true,
        jobId,
        snapshotId,
        projectId,
        type,
        // Keep the queue's latest progress when attaching the global indicator
        // to a job that was already running before the response arrived.
        progress: typeof progress === "number"
          ? Math.max(prev.analysis.jobId === jobId ? prev.analysis.progress : 0, progress)
          : (prev.analysis.jobId === jobId ? prev.analysis.progress : 8),
        step: "Initializing test analysis environment...",
        error: null,
        completedAt: null,
      },
    }));
  }, []);

  const updateAnalysisProgress = useCallback((progress, step) => {
    setProcesses((prev) => ({
      ...prev,
      analysis: {
        ...prev.analysis,
        progress: typeof progress === "number" ? progress : prev.analysis.progress,
        step: step || prev.analysis.step,
      },
    }));
  }, []);

  const completeAnalysis = useCallback((arg1 = true, arg2 = null) => {
    let success = true;
    let error = null;
    let step = "Analysis completed successfully!";

    if (typeof arg1 === "string") {
      success = true;
      step = arg1;
      error = arg2 || null;
    } else if (typeof arg1 === "boolean") {
      success = arg1;
      error = arg2 || null;
      step = success ? "Analysis completed successfully!" : (error || "Analysis failed.");
    } else if (arg1 && typeof arg1 === "object") {
      success = arg1.success !== false;
      error = arg1.error || null;
      step = arg1.step || arg1.message || (success ? "Analysis completed successfully!" : "Analysis failed.");
    }

    setProcesses((prev) => ({
      ...prev,
      analysis: {
        ...prev.analysis,
        isRunning: false,
        progress: success ? 100 : prev.analysis.progress,
        step,
        error,
        completedAt: Date.now(),
      },
    }));
    scheduleAutoDismiss("analysis", error ? 4500 : 3500);
  }, [scheduleAutoDismiss]);

  // Methods for Inline Suggestion Process
  const startSuggestion = useCallback(({ snapshotId, projectId, type = "unit", totalFiles = 0, initialMessage = "", jobId = null }) => {
    if (autoDismissTimersRef.current.suggestion) {
      clearTimeout(autoDismissTimersRef.current.suggestion);
      delete autoDismissTimersRef.current.suggestion;
    }
    setProcesses((prev) => ({
      ...prev,
      suggestion: {
        isGenerating: true,
        jobId: jobId || prev.suggestion.jobId || null,
        snapshotId,
        projectId,
        type,
        totalFiles,
        completedFiles: 0,
        currentFile: "",
        message: initialMessage || `Generating inline test suggestions for ${totalFiles} files...`,
        completedAt: null,
        completedMessage: null,
      },
    }));
  }, []);

  const updateSuggestionProgress = useCallback(({ completedFiles, totalFiles, currentFile, message, filePath, fileSuggestions, snapshotId }) => {
    setProcesses((prev) => ({
      ...prev,
      suggestion: {
        ...prev.suggestion,
        completedFiles: typeof completedFiles === "number" ? completedFiles : prev.suggestion.completedFiles,
        totalFiles: typeof totalFiles === "number" ? totalFiles : prev.suggestion.totalFiles,
        currentFile: currentFile || prev.suggestion.currentFile,
        message: message || prev.suggestion.message,
      },
    }));

    if (snapshotId && filePath && fileSuggestions) {
      saveFileSuggestions(snapshotId, filePath, fileSuggestions);
    }
  }, []);

  const completeSuggestion = useCallback((message = "") => {
    setProcesses((prev) => ({
      ...prev,
      suggestion: {
        ...prev.suggestion,
        isGenerating: false,
        completedAt: Date.now(),
        completedMessage: message || `✓ Generated inline test suggestions under ${prev.suggestion.completedFiles || prev.suggestion.totalFiles} files!`,
      },
    }));
    scheduleAutoDismiss("suggestion", 3500);
  }, [scheduleAutoDismiss]);

  // Methods for Bulk Apply Process
  const startBulkApply = useCallback(({
    snapshotId,
    projectId,
    jobId = null,
    totalCount = 0,
    totalFiles = 0,
    totalSugs = 0,
    step = "",
    type = "unit",
    stats = null,
    progressPct = 0,
    phase = "merge",
  }) => {
    if (autoDismissTimersRef.current.bulkApply) {
      clearTimeout(autoDismissTimersRef.current.bulkApply);
      delete autoDismissTimersRef.current.bulkApply;
    }
    const resolvedTotalCount = totalCount || totalSugs || totalFiles || 0;
    setProcesses((prev) => ({
      ...prev,
      bulkApply: {
        isApplying: true,
        jobId: jobId || prev.bulkApply.jobId || null,
        snapshotId,
        projectId,
        type,
        totalCount: resolvedTotalCount,
        totalFiles: totalFiles || (totalCount > 0 ? totalCount : 0),
        totalSugs: totalSugs || resolvedTotalCount,
        completedCount: 0,
        currentFile: "",
        stats: stats || (resolvedTotalCount > 0 ? `0/${resolvedTotalCount}` : "Applying..."),
        progressPct: progressPct !== undefined ? progressPct : 0,
        phase: phase || "merge",
        step: step || `Applying ${resolvedTotalCount} test suggestions across files...`,
        completedAt: null,
        result: null,
      },
    }));
  }, []);

  const updateBulkApplyStep = useCallback((stepOrUpdate) => {
    setProcesses((prev) => {
      const update = typeof stepOrUpdate === "string" ? { step: stepOrUpdate } : (stepOrUpdate || {});
      const completedCount = update.completedCount !== undefined ? update.completedCount : prev.bulkApply.completedCount;
      const totalCount = update.totalCount !== undefined ? update.totalCount : prev.bulkApply.totalCount;

      // Extract [X/N] from step string if present to guarantee synchronization
      const stepMatch = typeof update.step === "string" ? update.step.match(/\[(\d+)\/(\d+)\]/) : null;
      const stepCurrent = stepMatch ? parseInt(stepMatch[1], 10) : null;
      const stepTotal = stepMatch ? parseInt(stepMatch[2], 10) : null;

      const effectiveCompleted = stepCurrent !== null ? stepCurrent : completedCount;
      const effectiveTotal = stepTotal !== null ? stepTotal : totalCount;

      const stats = update.stats !== undefined
        ? update.stats
        : (effectiveTotal > 0 ? `${effectiveCompleted}/${effectiveTotal}` : prev.bulkApply.stats);
      const progressPct = update.progressPct !== undefined
        ? update.progressPct
        : (effectiveTotal > 0 ? Math.min(100, Math.max(4, Math.round((effectiveCompleted / effectiveTotal) * 100))) : prev.bulkApply.progressPct);

      return {
        ...prev,
        bulkApply: {
          ...prev.bulkApply,
          ...update,
          completedCount: effectiveCompleted,
          totalCount: effectiveTotal,
          stats,
          progressPct,
          phase: update.phase || prev.bulkApply.phase,
          step: update.step || prev.bulkApply.step,
        },
      };
    });
  }, []);

  const completeBulkApply = useCallback((result = null) => {
    setProcesses((prev) => ({
      ...prev,
      bulkApply: {
        ...prev.bulkApply,
        isApplying: false,
        completedAt: Date.now(),
        result,
        progressPct: 100,
        stats: "Done",
        phase: "done",
        step: result?.error ? `Applied with errors: ${result.error}` : (result?.message || "✓ Successfully applied test suggestions!"),
      },
    }));
    scheduleAutoDismiss("bulkApply", 3500);
  }, [scheduleAutoDismiss]);

const sanitizeCachedSuggestions = (sugsMap) => {
  if (!sugsMap || typeof sugsMap !== "object") return {};
  const cleaned = {};
  for (const [key, val] of Object.entries(sugsMap)) {
    if (Array.isArray(val)) {
      cleaned[key] = val.map((sug) => {
        if (!sug || typeof sug !== "object") return sug;
        const code =
          sug.fullUpdatedContent ||
          sug.generatedCode ||
          sug.suggestedTestCode ||
          sug.testCode ||
          "";
        const hydrated = {
          ...sug,
          fullUpdatedContent: code,
          generatedCode: code,
          suggestedTestCode: code,
          testCode: code,
        };
        if (hydrated.status === "APPLYING") {
          return {
            ...hydrated,
            status: hydrated.testRunError ? "FAILED" : "GENERATED",
          };
        }
        return hydrated;
      });
    } else {
      cleaned[key] = val;
    }
  }
  return cleaned;
};

const compactSuggestionsForStorage = (sugsMap) => {
  if (!sugsMap || typeof sugsMap !== "object") return {};
  const compacted = {};
  for (const [key, val] of Object.entries(sugsMap)) {
    if (!Array.isArray(val)) continue;
    compacted[key] = val.map((sug) => {
      if (!sug || typeof sug !== "object") return sug;
      const code =
        sug.fullUpdatedContent ||
        sug.generatedCode ||
        sug.suggestedTestCode ||
        sug.testCode ||
        "";
      const {
        generatedCode: _g,
        suggestedTestCode: _s,
        testCode: _t,
        ...rest
      } = sug;
      return {
        ...rest,
        fullUpdatedContent: code,
      };
    });
  }
  return compacted;
};

  // Suggestions Cache Management (Persisted in localStorage by snapshotId so reloads/tabs never lose generated scenarios)
  const getSuggestions = useCallback((snapshotId) => {
    if (!snapshotId) return {};
    if (
      suggestionsCacheRef.current[snapshotId] &&
      Object.keys(suggestionsCacheRef.current[snapshotId]).length > 0
    ) {
      return sanitizeCachedSuggestions(suggestionsCacheRef.current[snapshotId]);
    }
    const candidateKeys = [
      `${SUGGESTIONS_STORAGE_PREFIX}${snapshotId}`,
      `${SUGGESTIONS_STORAGE_PREFIX}${sessionUserId || "anonymous"}_${snapshotId}`,
      `${SUGGESTIONS_STORAGE_PREFIX}anonymous_${snapshotId}`,
    ];
    for (const storage of [localStorage, sessionStorage]) {
      for (const k of candidateKeys) {
        try {
          const raw = storage.getItem(k);
          if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object" && Object.keys(parsed).length > 0) {
              const hydrated = sanitizeCachedSuggestions(parsed);
              suggestionsCacheRef.current[snapshotId] = hydrated;
              return hydrated;
            }
          }
        } catch (_) {}
      }
    }
    return {};
  }, [sessionUserId]);

  const saveSuggestions = useCallback((snapshotId, sugsMap) => {
    if (!snapshotId || !sugsMap || typeof sugsMap !== "object") return;
    const keys = Object.keys(sugsMap);
    // Guard against mount-time empty state `{}` overwriting persisted suggestions
    if (keys.length === 0) {
      const existingCached = suggestionsCacheRef.current[snapshotId];
      if (existingCached && Object.keys(existingCached).length > 0) {
        return;
      }
      try {
        const existingRaw = localStorage.getItem(`${SUGGESTIONS_STORAGE_PREFIX}${snapshotId}`);
        if (existingRaw && existingRaw !== "{}") return;
      } catch (_) {}
    }
    const hydrated = sanitizeCachedSuggestions(sugsMap);
    suggestionsCacheRef.current[snapshotId] = hydrated;
    const payload = JSON.stringify(compactSuggestionsForStorage(hydrated));
    try {
      localStorage.setItem(`${SUGGESTIONS_STORAGE_PREFIX}${snapshotId}`, payload);
    } catch (_) {}
    try {
      sessionStorage.setItem(`${SUGGESTIONS_STORAGE_PREFIX}${sessionUserId || "anonymous"}_${snapshotId}`, payload);
    } catch (_) {}
  }, [sessionUserId]);

  const saveFileSuggestions = useCallback((snapshotId, filePath, fileSugs) => {
    if (!snapshotId || !filePath) return;
    const current = suggestionsCacheRef.current[snapshotId] || getSuggestions(snapshotId) || {};
    const updated = sanitizeCachedSuggestions({
      ...current,
      [filePath]: fileSugs,
    });
    suggestionsCacheRef.current[snapshotId] = updated;
    const payload = JSON.stringify(compactSuggestionsForStorage(updated));
    try {
      localStorage.setItem(`${SUGGESTIONS_STORAGE_PREFIX}${snapshotId}`, payload);
    } catch (_) {}
    try {
      sessionStorage.setItem(`${SUGGESTIONS_STORAGE_PREFIX}${sessionUserId || "anonymous"}_${snapshotId}`, payload);
    } catch (_) {}
  }, [sessionUserId, getSuggestions]);

  const getUnitTestVersionsCache = useCallback((snapshotId) => {
    if (!snapshotId) return {};
    if (versionsCacheRef.current[snapshotId]) return versionsCacheRef.current[snapshotId];
    try {
      const raw = sessionStorage.getItem(`${VERSIONS_STORAGE_PREFIX}${sessionUserId || "anonymous"}_${snapshotId}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        versionsCacheRef.current[snapshotId] = parsed;
        return parsed;
      }
    } catch (_) {}
    return {};
  }, [sessionUserId]);

  const saveUnitTestVersionsCache = useCallback((snapshotId, versionsMap) => {
    if (!snapshotId) return;
    versionsCacheRef.current[snapshotId] = versionsMap;
    try {
      sessionStorage.setItem(`${VERSIONS_STORAGE_PREFIX}${sessionUserId || "anonymous"}_${snapshotId}`, JSON.stringify(versionsMap));
    } catch (_) {}
  }, [sessionUserId]);

  const updateFileActiveVersionCache = useCallback((snapshotId, filePath, newActiveVersion) => {
    if (!snapshotId || !filePath) return;
    const current = versionsCacheRef.current[snapshotId] || {};
    const normKey = filePath.replace(/\\/g, "/");
    const updated = { ...current };
    if (updated[normKey]) {
      updated[normKey] = {
        ...updated[normKey],
        currentVersion: Number(newActiveVersion),
        versions: (updated[normKey].versions || []).map(v => ({
          ...v,
          isActive: v.version === Number(newActiveVersion)
        }))
      };
      versionsCacheRef.current[snapshotId] = updated;
      try {
        sessionStorage.setItem(`${VERSIONS_STORAGE_PREFIX}${sessionUserId || "anonymous"}_${snapshotId}`, JSON.stringify(updated));
      } catch (_) {}
    }
  }, [sessionUserId]);

  const updateSingleSuggestionCode = useCallback((snapshotId, filePath, sugId, newCode) => {
    if (!snapshotId || !filePath) return;
    const current = suggestionsCacheRef.current[snapshotId] || getSuggestions(snapshotId) || {};
    const fileList = current[filePath] || [];
    const updatedList = fileList.map((s) =>
      (s.suggestionId === sugId || s.id === sugId)
        ? {
            ...s,
            fullUpdatedContent: newCode,
            generatedCode: newCode,
            suggestedTestCode: newCode,
            testCode: newCode,
            status: "EDITED",
          }
        : s
    );
    const updated = sanitizeCachedSuggestions({ ...current, [filePath]: updatedList });
    suggestionsCacheRef.current[snapshotId] = updated;
    const payload = JSON.stringify(compactSuggestionsForStorage(updated));
    try {
      localStorage.setItem(`${SUGGESTIONS_STORAGE_PREFIX}${snapshotId}`, payload);
    } catch (_) {}
    try {
      sessionStorage.setItem(`${SUGGESTIONS_STORAGE_PREFIX}${sessionUserId || "anonymous"}_${snapshotId}`, payload);
    } catch (_) {}
  }, [sessionUserId, getSuggestions]);

  const removeFileSuggestions = useCallback((snapshotId, filePath) => {
    if (!snapshotId || !filePath) return;
    const current = suggestionsCacheRef.current[snapshotId] || getSuggestions(snapshotId) || {};
    const updated = { ...current, [filePath]: [] };
    // Also mark any path variant as empty array so DB hydration knows it was explicitly removed
    Object.keys(updated).forEach((k) => {
      if (k !== filePath && (k.endsWith(filePath) || filePath.endsWith(k))) {
        updated[k] = [];
      }
    });
    suggestionsCacheRef.current[snapshotId] = updated;
    const payload = JSON.stringify(compactSuggestionsForStorage(updated));
    try {
      localStorage.setItem(`${SUGGESTIONS_STORAGE_PREFIX}${snapshotId}`, payload);
    } catch (_) {}
    try {
      sessionStorage.setItem(`${SUGGESTIONS_STORAGE_PREFIX}${sessionUserId || "anonymous"}_${snapshotId}`, payload);
    } catch (_) {}
  }, [sessionUserId, getSuggestions]);

  // Computed summary
  const hasActiveProcess = Boolean(
    processes.analysis.isRunning ||
    processes.suggestion.isGenerating ||
    processes.bulkApply.isApplying
  );

  const recentlyCompleted = Boolean(
    (processes.suggestion.completedMessage && processes.suggestion.completedAt && (Date.now() - processes.suggestion.completedAt < 4000)) ||
    (processes.bulkApply.completedAt && (Date.now() - processes.bulkApply.completedAt < 4000)) ||
    (processes.analysis.completedAt && !processes.analysis.error && (Date.now() - processes.analysis.completedAt < 4000)) ||
    (processes.analysis.error && processes.analysis.completedAt && (Date.now() - processes.analysis.completedAt < 5000))
  );

  const value = {
    processes,
    hasActiveProcess,
    recentlyCompleted,
    startAnalysis,
    updateAnalysisProgress,
    completeAnalysis,
    startSuggestion,
    updateSuggestionProgress,
    completeSuggestion,
    startBulkApply,
    updateBulkApplyStep,
    completeBulkApply,
    dismissProcess,
    dismissAll,
    clearOtherProjectProcesses,
    scheduleAutoDismiss,
    getSuggestions,
    saveSuggestions,
    saveFileSuggestions,
    removeFileSuggestions,
    updateSingleSuggestionCode,
  };

  return (
    <RunningProcessContext.Provider value={value}>
      {children}
    </RunningProcessContext.Provider>
  );
}

export function useRunningProcess() {
  const ctx = useContext(RunningProcessContext);
  if (!ctx) {
    throw new Error("useRunningProcess must be used within a RunningProcessProvider");
  }
  return ctx;
}

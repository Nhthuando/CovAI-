import { useCallback, useEffect, useRef, useState } from "react";
import { io } from "socket.io-client";
import {
  SOCKET_URL,
  attachSocketAuthRecovery,
  socketAuth,
} from "../../../lib/authSession.js";
import {
  cancelSecurityScanJobApi,
  exportSecurityScanReportApi,
  getSecurityScanHistoryApi,
  getSecurityScanReportApi,
  getSecurityScanRulesApi,
  triggerSecurityScanApi,
} from "../../../services/securityScan.service.js";
import { triggerBrowserDownload } from "./securityScanUtils.js";

const ACTIVE_JOB_STATUSES = new Set(["QUEUED", "RUNNING"]);
const MAX_LIVE_LOGS = 50;

export function useSecurityScan({ projectId, snapshotId = null }) {
  const [report, setReport] = useState(null);
  const [history, setHistory] = useState([]);
  const [rules, setRules] = useState([]);
  const [loading, setLoading] = useState(Boolean(projectId));
  const [historyLoading, setHistoryLoading] = useState(false);
  const [rulesLoading, setRulesLoading] = useState(false);
  const [error, setError] = useState("");
  const [exportNotice, setExportNotice] = useState("");
  const [starting, setStarting] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [exportingFormat, setExportingFormat] = useState(null);
  const [liveLogs, setLiveLogs] = useState([]);
  const mountedRef = useRef(true);
  const exportNoticeTimerRef = useRef(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (exportNoticeTimerRef.current) {
        clearTimeout(exportNoticeTimerRef.current);
      }
    };
  }, []);

  const loadRules = useCallback(async () => {
    if (!projectId || rules.length > 0 || rulesLoading) return rules;
    setRulesLoading(true);
    try {
      const items = await getSecurityScanRulesApi(projectId);
      if (mountedRef.current) {
        setRules(items);
      }
      return items;
    } catch (err) {
      console.error("[useSecurityScan] Failed to load rules catalog:", err);
      return [];
    } finally {
      if (mountedRef.current) {
        setRulesLoading(false);
      }
    }
  }, [projectId, rules, rulesLoading]);

  const loadHistory = useCallback(async () => {
    if (!projectId) return [];
    setHistoryLoading(true);
    try {
      const items = await getSecurityScanHistoryApi(projectId, {
        snapshotId,
        limit: 15,
      });
      if (mountedRef.current) {
        setHistory(items);
      }
      return items;
    } catch (err) {
      console.error("[useSecurityScan] Failed to load history:", err);
      return [];
    } finally {
      if (mountedRef.current) {
        setHistoryLoading(false);
      }
    }
  }, [projectId, snapshotId]);

  const loadReport = useCallback(
    async ({ silent = false } = {}) => {
      if (!projectId) {
        setReport(null);
        setLoading(false);
        return null;
      }
      if (!silent) setLoading(true);
      setError("");
      try {
        const data = await getSecurityScanReportApi(projectId, snapshotId);
        if (!mountedRef.current) return null;
        setReport(data);
        return data;
      } catch (err) {
        if (!mountedRef.current) return null;
        setError(err?.message || "Failed to load security scan report");
        return null;
      } finally {
        if (mountedRef.current && !silent) {
          setLoading(false);
        }
      }
    },
    [projectId, snapshotId],
  );

  // Initial load without synchronous setState inside effect body (React 19 ESLint clean)
  useEffect(() => {
    if (!projectId) return undefined;
    let cancelled = false;

    Promise.all([
      getSecurityScanReportApi(projectId, snapshotId),
      getSecurityScanHistoryApi(projectId, { snapshotId, limit: 15 }).catch(() => []),
    ])
      .then(([reportData, historyData]) => {
        if (cancelled) return;
        setError("");
        setReport(reportData);
        setHistory(historyData);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err?.message || "Failed to load security scan report");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [projectId, snapshotId]);

  const latestJob = report?.latestJob || null;
  const activeJobId =
    latestJob && ACTIVE_JOB_STATUSES.has(latestJob.status) ? latestJob.id : null;

  useEffect(() => {
    if (!projectId || !activeJobId) return undefined;

    const timer = setInterval(() => {
      void loadReport({ silent: true });
    }, 3000);

    const socket = io(SOCKET_URL, {
      auth: socketAuth,
      transports: ["websocket", "polling"],
    });
    attachSocketAuthRecovery(socket, {
      onReauthenticated: () => {
        if (socket.connected) {
          socket.emit("project:subscribe", { projectId });
        }
      },
    });

    const handleConnect = () => {
      socket.emit("project:subscribe", { projectId });
    };

    const handleJobLog = (payload) => {
      if (!payload || payload.jobId !== activeJobId) return;
      if (payload.message) {
        setLiveLogs((prev) => [
          ...prev.slice(-(MAX_LIVE_LOGS - 1)),
          {
            id: payload.id || `${Date.now()}-${Math.random()}`,
            level: payload.level || "INFO",
            message: String(payload.message),
            createdAt: payload.createdAt || new Date().toISOString(),
          },
        ]);
      }
    };

    const handleProjectEvent = (event) => {
      if (!event || event.projectId !== projectId) return;
      if (
        (event.type === "job.updated" || event.type === "operation.finished") &&
        event.resourceId === activeJobId
      ) {
        void loadReport({ silent: true });
        void loadHistory();
      }
    };

    const handleJobUpdated = (payload) => {
      if (!payload || (payload.id !== activeJobId && payload.jobId !== activeJobId)) return;
      if (!ACTIVE_JOB_STATUSES.has(payload.status)) {
        void loadReport({ silent: true });
        void loadHistory();
      }
    };

    socket.on("connect", handleConnect);
    socket.on("job:log", handleJobLog);
    socket.on("project:event", handleProjectEvent);
    socket.on("job:updated", handleJobUpdated);

    return () => {
      clearInterval(timer);
      socket.off("connect", handleConnect);
      socket.off("job:log", handleJobLog);
      socket.off("project:event", handleProjectEvent);
      socket.off("job:updated", handleJobUpdated);
      socket.emit("project:unsubscribe", { projectId });
      socket.disconnect();
    };
  }, [projectId, activeJobId, loadReport, loadHistory]);

  const runScan = useCallback(
    async ({ includeAi = true } = {}) => {
      if (!projectId || starting) return;
      setStarting(true);
      setError("");
      setLiveLogs([]);
      try {
        const result = await triggerSecurityScanApi(projectId, {
          snapshotId,
          includeAi,
        });
        const job = result?.job;
        if (job && mountedRef.current) {
          setLiveLogs([
            {
              id: `queued-${job.id}`,
              level: "INFO",
              message: `Queued security scan job ${job.id} (${includeAi ? "Static + AI" : "Static rules only"})`,
              createdAt: new Date().toISOString(),
            },
          ]);
          setReport((prev) => ({
            ...(prev || {}),
            projectId,
            snapshotId: result?.snapshotId || prev?.snapshotId || snapshotId,
            hasSnapshot: true,
            latestJob: job,
          }));
        }
        await loadReport({ silent: true });
        await loadHistory();
      } catch (err) {
        if (mountedRef.current) {
          setError(err?.message || "Failed to start security scan");
        }
      } finally {
        if (mountedRef.current) setStarting(false);
      }
    },
    [projectId, snapshotId, starting, loadReport, loadHistory],
  );

  const cancelActiveScan = useCallback(async () => {
    if (!projectId || !activeJobId || canceling) return;
    setCanceling(true);
    setError("");
    try {
      await cancelSecurityScanJobApi(projectId, activeJobId);
      await loadReport({ silent: true });
      await loadHistory();
    } catch (err) {
      if (mountedRef.current) {
        setError(err?.message || "Failed to cancel active security scan");
      }
    } finally {
      if (mountedRef.current) setCanceling(false);
    }
  }, [projectId, activeJobId, canceling, loadReport, loadHistory]);

  const exportReport = useCallback(
    async (format) => {
      if (!projectId || exportingFormat) return;
      setExportingFormat(format);
      setError("");
      try {
        const fileData = await exportSecurityScanReportApi(projectId, {
          snapshotId,
          format,
        });
        triggerBrowserDownload(fileData);
        if (mountedRef.current) {
          setExportNotice(`Exported ${fileData.filename}`);
          if (exportNoticeTimerRef.current) {
            clearTimeout(exportNoticeTimerRef.current);
          }
          exportNoticeTimerRef.current = setTimeout(() => {
            if (mountedRef.current) setExportNotice("");
          }, 3500);
        }
      } catch (err) {
        if (mountedRef.current) {
          setError(err?.message || "Failed to export security scan report");
        }
      } finally {
        if (mountedRef.current) setExportingFormat(null);
      }
    },
    [projectId, snapshotId, exportingFormat],
  );

  return {
    report,
    history,
    rules,
    loading,
    historyLoading,
    rulesLoading,
    error,
    exportNotice,
    starting,
    canceling,
    exportingFormat,
    liveLogs,
    activeJobId,
    isScanActive: Boolean(activeJobId),
    refresh: async () => {
      await Promise.all([loadReport({ silent: false }), loadHistory()]);
    },
    runScan,
    cancelActiveScan,
    exportReport,
    loadHistory,
    loadRules,
  };
}

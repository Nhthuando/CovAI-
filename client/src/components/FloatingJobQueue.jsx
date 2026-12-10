import { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from "react";
import { useLocation } from "react-router-dom";
import {
  ListOrdered,
  GripVertical,
  X,
  EyeOff,
  RefreshCw,
  Loader2,
} from "lucide-react";
import { getAccessToken } from "../lib/authSession.js";
import {
  FLOATING_QUEUE_OPEN_EVENT,
  FLOATING_QUEUE_VISIBILITY_EVENT,
  OTHER_TASK_EVENT,
  clampFloatingPos,
  getDefaultFloatingPos,
  hasSavedFloatingJobQueuePos,
  isFloatingJobQueueVisible,
  loadFloatingJobQueuePos,
  saveFloatingJobQueuePos,
  setFloatingJobQueueVisible,
} from "../lib/floatingJobQueuePrefs.js";
import {
  getProjectJobsApi,
  getUserJobsApi,
} from "../services/job.service.js";
import { useToast } from "./dashboard/ToastContext.jsx";
import JobTaskList, { formatDurationMs } from "./common/JobTaskList.jsx";

// Paused jobs still count as active work in the pill badge
const ACTIVE_STATUSES = new Set(["QUEUED", "RUNNING", "PAUSED"]);
const PUBLIC_PATHS = ["/", "/login", "/register", "/reset-password", "/privacy", "/terms", "/telemetry", "/auth/github/callback"];
const DRAG_THRESHOLD_PX = 5;

function isPublicRoute(pathname) {
  if (PUBLIC_PATHS.includes(pathname)) return true;
  if (pathname.startsWith("/invitations/")) return true;
  return false;
}

export default function FloatingJobQueue() {
  const location = useLocation();
  const { showToast } = useToast();

  const [hasToken, setHasToken] = useState(() => Boolean(getAccessToken()));
  const [visible, setVisible] = useState(() => isFloatingJobQueueVisible());
  const [isOpen, setIsOpen] = useState(false);
  const [position, setPosition] = useState(() => loadFloatingJobQueuePos());
  const [isDragging, setIsDragging] = useState(false);

  const [jobs, setJobs] = useState([]);
  const [otherTasks, setOtherTasks] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [domainFilter, setDomainFilter] = useState("all");

  const buttonRef = useRef(null);
  const hasCustomPosRef = useRef(hasSavedFloatingJobQueuePos());
  const dragStateRef = useRef({
    active: false,
    moved: false,
    startX: 0,
    startY: 0,
    originX: 0,
    originY: 0,
  });

  // Extract current projectId from query string or /project/:id path
  const currentProjectId = useMemo(() => {
    const queryProjectId = new URLSearchParams(location.search).get("projectId");
    if (queryProjectId) return queryProjectId;
    const match = location.pathname.match(/^\/project\/([^/]+)/);
    return match ? match[1] : null;
  }, [location.pathname, location.search]);

  useEffect(() => {
    const handleOtherTask = (event) => {
      const detail = event?.detail || {};
      const task = detail.task || detail;
      if (!task?.id) return;
      if (task.projectId && currentProjectId && task.projectId !== currentProjectId) return;
      setOtherTasks((previous) => {
        const next = previous.filter((item) => item.id !== task.id);
        return [...next, { ...task, type: "OTHER", isLocal: true }].slice(-30);
      });
    };
    window.addEventListener(OTHER_TASK_EVENT, handleOtherTask);
    return () => window.removeEventListener(OTHER_TASK_EVENT, handleOtherTask);
  }, [currentProjectId]);

  const hiddenRoute = !hasToken || isPublicRoute(location.pathname);

  // Sync auth & floating visibility events across tabs and Settings
  useEffect(() => {
    const syncAuth = () => setHasToken(Boolean(getAccessToken()));
    const syncVisibility = (e) => {
      const next = typeof e?.detail?.visible === "boolean" ? e.detail.visible : isFloatingJobQueueVisible();
      setVisible(next);
      if (!next) setIsOpen(false);
    };
    const handleOpenEvent = (e) => {
      setVisible(true);
      setIsOpen(true);
      if (e?.detail?.domain) {
        setDomainFilter(e.detail.domain);
      }
    };
    const handleStorage = (e) => {
      if (e.key === "token" || e.key === "user" || e.key === null) syncAuth();
      if (e.key === "covai_floating_job_queue_visible") syncVisibility({});
    };

    window.addEventListener("covai:auth-change", syncAuth);
    window.addEventListener("covai:token-refreshed", syncAuth);
    window.addEventListener(FLOATING_QUEUE_VISIBILITY_EVENT, syncVisibility);
    window.addEventListener(FLOATING_QUEUE_OPEN_EVENT, handleOpenEvent);
    window.addEventListener("storage", handleStorage);
    return () => {
      window.removeEventListener("covai:auth-change", syncAuth);
      window.removeEventListener("covai:token-refreshed", syncAuth);
      window.removeEventListener(FLOATING_QUEUE_VISIBILITY_EVENT, syncVisibility);
      window.removeEventListener(FLOATING_QUEUE_OPEN_EVENT, handleOpenEvent);
      window.removeEventListener("storage", handleStorage);
    };
  }, []);

  // Re-check auth asynchronously whenever route changes
  useEffect(() => {
    const id = setTimeout(() => {
      setHasToken(Boolean(getAccessToken()));
    }, 0);
    return () => clearTimeout(id);
  }, [location.pathname, location.search]);

  // Keep button clamped inside viewport (or bottom-centered if not dragged yet) when window resizes
  useEffect(() => {
    const handleResize = () => {
      const rect = buttonRef.current?.getBoundingClientRect();
      const w = rect?.width || 180;
      const h = rect?.height || 38;
      if (!hasCustomPosRef.current) {
        setPosition(getDefaultFloatingPos(w, h));
      } else {
        setPosition((prev) => clampFloatingPos(prev, w, h));
      }
    };
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  const fetchJobs = useCallback(
    async (silent = false) => {
      if (hiddenRoute || (!visible && !isOpen)) return;
      if (!silent) setLoading(true);
      try {
        let rows = [];
        if (currentProjectId) {
          try {
            const res = await getProjectJobsApi(currentProjectId);
            rows = res?.jobs || [];
          } catch (projErr) {
            console.warn("[FloatingJobQueue] Project jobs fetch failed, falling back to user jobs:", projErr?.message);
            const userRes = await getUserJobsApi();
            rows = (userRes?.jobs || []).filter((j) => j.projectId === currentProjectId);
          }
        } else {
          const userRes = await getUserJobsApi();
          rows = userRes?.jobs || [];
        }
        setJobs(rows);
        setError(null);
      } catch (err) {
        console.error("[FloatingJobQueue] Failed to load job queue:", err);
        setError(err?.message || "Unable to fetch job queue");
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [currentProjectId, hiddenRoute, visible, isOpen],
  );

  // Coverage requests can spend time flushing collaborative editors before
  // the server creates the durable job. Keep that admission visible now so
  // the queue never looks idle while the request is being submitted.
  const [admissionNotices, setAdmissionNotices] = useState([]);
  useEffect(() => {
    const matchesCurrentProject = (detail) => (
      !detail?.projectId || !currentProjectId || detail.projectId === currentProjectId
    );
    const handleStarted = (event) => {
      const detail = event?.detail;
      if (!detail?.admissionId || !matchesCurrentProject(detail)) return;
      setAdmissionNotices((previous) => [
        ...previous.filter((notice) => notice.admissionId !== detail.admissionId),
        { ...detail, status: "SUBMITTING", createdAt: new Date().toISOString() },
      ].slice(-3));
    };
    const handleResolved = (event) => {
      const detail = event?.detail;
      if (!detail?.admissionId || !matchesCurrentProject(detail)) return;
      setAdmissionNotices((previous) => previous.filter((notice) => notice.admissionId !== detail.admissionId));
      void fetchJobs(true);
    };
    const handleFailed = (event) => {
      const detail = event?.detail;
      if (!detail?.admissionId || !matchesCurrentProject(detail)) return;
      setAdmissionNotices((previous) => previous.map((notice) => (
        notice.admissionId === detail.admissionId
          ? { ...notice, status: "FAILED", message: detail.message }
          : notice
      )));
      window.setTimeout(() => {
        setAdmissionNotices((previous) => previous.filter((notice) => notice.admissionId !== detail.admissionId));
      }, 5000);
    };

    window.addEventListener("covai:job-admission-started", handleStarted);
    window.addEventListener("covai:job-admission-resolved", handleResolved);
    window.addEventListener("covai:job-admission-failed", handleFailed);
    return () => {
      window.removeEventListener("covai:job-admission-started", handleStarted);
      window.removeEventListener("covai:job-admission-resolved", handleResolved);
      window.removeEventListener("covai:job-admission-failed", handleFailed);
    };
  }, [currentProjectId, fetchJobs]);

  // Generation and other background actions can create a durable job without
  // going through the coverage admission helpers. Refresh immediately so the
  // queue reflects the click instead of waiting for the idle polling interval.
  useEffect(() => {
    const handleJobCreated = (event) => {
      const detail = event?.detail;
      if (!detail?.jobId) return;
      if (detail.projectId && currentProjectId && detail.projectId !== currentProjectId) return;
      void fetchJobs(true);
    };
    window.addEventListener("covai:job-created", handleJobCreated);
    return () => window.removeEventListener("covai:job-created", handleJobCreated);
  }, [currentProjectId, fetchJobs]);

  const queueJobs = useMemo(() => [...jobs, ...otherTasks], [jobs, otherTasks]);

  // Initial fetch & adaptive polling
  const activeCount = useMemo(
    () => queueJobs.filter((job) => ACTIVE_STATUSES.has(job.status)).length,
    [queueJobs],
  );
  const totalActiveCount = activeCount + admissionNotices.length;

  const primaryEtaLabel = useMemo(() => {
    const primary =
      jobs.find((job) => job.status === "RUNNING") ||
      jobs.find((job) => ACTIVE_STATUSES.has(job.status));
    if (!primary) return null;
    let remainingMs = null;
    if (typeof primary.estimatedRemainingMs === "number" && Number.isFinite(primary.estimatedRemainingMs)) {
      remainingMs = Math.max(0, primary.estimatedRemainingMs);
    } else if (primary.estimatedFinishAt) {
      const ts = new Date(primary.estimatedFinishAt).getTime();
      if (!Number.isNaN(ts)) remainingMs = Math.max(0, ts - Date.now());
    }
    if (remainingMs === null) return null;
    return remainingMs < 1000 ? "~1s" : `~${formatDurationMs(remainingMs, { roundSeconds: true })}`;
  }, [jobs]);

  // Keep default bottom-center alignment accurate across label/badge width changes until user drags it
  useLayoutEffect(() => {
    if (hasCustomPosRef.current || hiddenRoute || !visible || !buttonRef.current) return;
    const rect = buttonRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const centered = getDefaultFloatingPos(rect.width, rect.height);
    setPosition((prev) =>
      prev.x === centered.x && prev.y === centered.y ? prev : centered,
    );
  }, [hiddenRoute, visible, totalActiveCount, queueJobs.length, primaryEtaLabel]);

  useEffect(() => {
    if (hiddenRoute || (!visible && !isOpen)) return undefined;
    const initialTimer = setTimeout(() => {
      fetchJobs(false);
    }, 0);
    const intervalMs = isOpen || activeCount > 0 ? 4000 : 18000;
    const timer = setInterval(() => {
      fetchJobs(true);
    }, intervalMs);
    return () => {
      clearTimeout(initialTimer);
      clearInterval(timer);
    };
  }, [hiddenRoute, visible, isOpen, activeCount, fetchJobs]);

  // Global pointer drag handling
  const handlePointerDown = (e) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.preventDefault();
    dragStateRef.current = {
      active: true,
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
      originX: position.x,
      originY: position.y,
    };

    const handlePointerMove = (moveEvent) => {
      const state = dragStateRef.current;
      if (!state.active) return;
      const dx = moveEvent.clientX - state.startX;
      const dy = moveEvent.clientY - state.startY;
      if (!state.moved && Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
        state.moved = true;
        setIsDragging(true);
      }
      if (state.moved) {
        const rect = buttonRef.current?.getBoundingClientRect();
        const clamped = clampFloatingPos(
          { x: state.originX + dx, y: state.originY + dy },
          rect?.width || 196,
          rect?.height || 42,
        );
        setPosition(clamped);
      }
    };

    const handlePointerUp = () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerUp);
      const state = dragStateRef.current;
      dragStateRef.current.active = false;
      setIsDragging(false);

      if (state.moved) {
        hasCustomPosRef.current = true;
        setPosition((latest) => {
          saveFloatingJobQueuePos(latest);
          return latest;
        });
      } else {
        setIsOpen((prev) => !prev);
      }
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerUp);
  };

  const handleHideFloatingButton = (e) => {
    e.stopPropagation();
    setFloatingJobQueueVisible(false);
    setVisible(false);
    setIsOpen(false);
    showToast({
      type: "info",
      title: "Job Queue Hidden",
      message: "Re-enable the floating Job Queue anytime in Settings → Appearance.",
    });
  };

  if (hiddenRoute) return null;

  return (
    <>
      {visible && (
        <div
          ref={buttonRef}
          onPointerDown={handlePointerDown}
          style={{ left: position.x, top: position.y }}
          role="button"
          tabIndex={0}
          aria-label="Open unified project Job Queue"
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setIsOpen((prev) => !prev);
            }
          }}
          className={`fixed z-[70] flex items-center gap-2 rounded-lg border px-2.5 py-2 select-none shadow-lg transition-colors duration-150 ${
            isDragging ? "cursor-grabbing border-[var(--color-border-strong)]" : "cursor-grab border-[var(--color-border-strong)] hover:border-[var(--color-text-muted)]"
          } bg-[var(--color-surface)] text-[var(--color-text)]`}
          title="Drag to move · Click to open Job Queue"
        >
          <GripVertical size={14} className="shrink-0 text-[var(--color-text-muted)]" aria-hidden="true" />

          {totalActiveCount > 0 ? (
            <span className="relative flex h-2.5 w-2.5 shrink-0 items-center justify-center">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[var(--color-text)] opacity-60" />
              <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-[var(--color-text)]" />
            </span>
          ) : (
            <ListOrdered size={14} className="shrink-0 text-[var(--color-text-secondary)]" aria-hidden="true" />
          )}

          <span className="text-xs font-semibold whitespace-nowrap">
            {admissionNotices.length > 0 && activeCount === 0 ? "Submitting..." : totalActiveCount > 0 ? "Jobs Active" : "Job Queue"}
          </span>

          <span
            className={`rounded-md px-1.5 py-0.5 text-[11px] font-mono font-semibold tabular-nums ${
              totalActiveCount > 0
                ? "bg-[var(--color-text)] text-[var(--color-bg)] border border-transparent"
                : "bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)] border border-[var(--color-border)]"
            }`}
          >
            {totalActiveCount > 0 ? totalActiveCount : jobs.length}
          </span>

          {activeCount > 0 && primaryEtaLabel && (
            <span
              className="text-[11px] font-mono tabular-nums text-[var(--color-text-muted)] whitespace-nowrap"
              title="Estimated time remaining for current job"
            >
              {primaryEtaLabel}
            </span>
          )}
        </div>
      )}

      {isOpen && (
        <div
          className="fixed inset-0 z-[80] flex items-center justify-center bg-black/75 p-3 sm:p-6"
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="unified-job-queue-title"
            className="flex h-[min(86vh,740px)] w-[min(96vw,980px)] flex-col overflow-hidden rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-bg)] text-[var(--color-text)] shadow-2xl"
          >
            {/* Header */}
            <div className="flex items-center justify-between gap-3 border-b border-[var(--color-border)] bg-[var(--color-surface)] px-5 py-3.5">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)]">
                  <ListOrdered size={14} />
                </div>
                <div className="min-w-0">
                  <h2 id="unified-job-queue-title" className="text-[13px] font-semibold leading-tight truncate">
                    {currentProjectId ? "Project Job Queue" : "All Projects Job Queue"}
                  </h2>
                  <p className="text-[11px] text-[var(--color-text-muted)] mt-0.5 truncate">
                    Background execution history across Import, Unit, Integration, System, AI Evaluation, and Other
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {visible && (
                  <button
                    type="button"
                    onClick={handleHideFloatingButton}
                    title="Hide floating Job Queue widget (re-enable in Settings → Appearance)"
                    aria-label="Hide floating Job Queue widget"
                    className="inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2.5 py-1 text-xs font-medium text-[var(--color-text-secondary)] hover:border-[var(--color-border-strong)] hover:text-[var(--color-text)] cursor-pointer transition-colors duration-150 active:scale-[0.98]"
                  >
                    <EyeOff size={12} />
                    <span>Hide Widget</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => fetchJobs(false)}
                  disabled={loading}
                  className="inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2.5 py-1 text-xs font-medium text-[var(--color-text-secondary)] hover:border-[var(--color-border-strong)] hover:text-[var(--color-text)] cursor-pointer transition-colors duration-150 active:scale-[0.98] disabled:opacity-50"
                >
                  <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
                  <span>Refresh</span>
                </button>
                <button
                  type="button"
                  onClick={() => setIsOpen(false)}
                  aria-label="Close Job Queue"
                  className="rounded-md p-1.5 text-[var(--color-text-muted)] hover:bg-[var(--color-surface-secondary)] hover:text-[var(--color-text)] cursor-pointer transition-colors duration-150"
                >
                  <X size={15} />
                </button>
              </div>
            </div>

            {admissionNotices.length > 0 && (
              <div className="border-b border-[var(--color-border)] bg-[var(--color-surface)] px-5 py-3">
                <div className="space-y-2">
                  {admissionNotices.map((notice) => (
                    <div key={notice.admissionId} className="flex items-center gap-2.5 text-xs">
                      {notice.status === "FAILED" ? (
                        <span className="h-2 w-2 shrink-0 rounded-full bg-rose-400" />
                      ) : (
                        <Loader2 size={13} className="shrink-0 animate-spin text-[var(--color-text-secondary)]" />
                      )}
                      <span className="font-medium text-[var(--color-text)]">
                        {notice.status === "FAILED" ? "Coverage request failed" : "Submitting coverage to Job Queue..."}
                      </span>
                      {notice.status === "FAILED" && notice.message && (
                        <span className="truncate text-[var(--color-text-muted)]">{notice.message}</span>
                      )}
                      {notice.status !== "FAILED" && (
                        <span className="font-mono text-[11px] tabular-nums text-[var(--color-text-muted)]">
                          {notice.coverageType} · waiting for server admission
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            <JobTaskList
              jobs={queueJobs}
              loading={loading}
              error={error}
              currentProjectId={currentProjectId}
              domainFilter={domainFilter}
              onDomainFilterChange={setDomainFilter}
              onRefresh={fetchJobs}
            />
          </div>
        </div>
      )}
    </>
  );
}

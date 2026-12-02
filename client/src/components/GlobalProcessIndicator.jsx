import React, { useState, useEffect, useCallback } from "react";
import { useNavigate, useLocation } from "react-router-dom";
import { useRunningProcess } from "../contexts/RunningProcessContext";
import {
  Sparkles,
  CheckCircle2,
  AlertTriangle,
  ArrowRight,
  X,
  ChevronDown,
  ChevronUp,
  Zap,
  Activity,
} from "lucide-react";

export default function GlobalProcessIndicator() {
  // ── 1. All React Hooks called unconditionally at the top level ──
  const {
    processes,
    hasActiveProcess,
    recentlyCompleted,
    dismissProcess,
    dismissAll,
    clearOtherProjectProcesses,
  } = useRunningProcess();
  const navigate = useNavigate();
  const location = useLocation();
  const [minimized, setMinimized] = useState(false);

  // Extract current projectId and active tab from query params or route path
  const searchParams = new URLSearchParams(location.search);
  const queryProjectId = searchParams.get("projectId");
  const pathMatch = location.pathname.match(/^\/project\/([^/]+)/);
  const currentProjectId = queryProjectId || (pathMatch ? pathMatch[1] : null);
  const currentTab = searchParams.get("tab") || "explorer";
  const currentCoverageType =
    searchParams.get("coverageType") || searchParams.get("type") || "unit";

  const isOutsideProject =
    location.pathname === "/projects" ||
    location.pathname === "/" ||
    location.pathname === "/login" ||
    location.pathname === "/register" ||
    location.pathname === "/reset-password";

  // Hook: Auto-dismiss or hide cache when navigating across projects or back to /projects
  useEffect(() => {
    if (isOutsideProject) {
      clearOtherProjectProcesses(null);
    } else if (currentProjectId) {
      clearOtherProjectProcesses(currentProjectId);
    }
  }, [currentProjectId, isOutsideProject, clearOtherProjectProcesses]);

  const navigateToCoverage = (coverageType = "unit", targetProjId = null) => {
    const params = new URLSearchParams(location.search);
    params.set("tab", "coverage");
    params.set("type", coverageType);
    // A leftover coverageType from another screen would override the requested type.
    params.delete("coverageType");
    const finalProjId = targetProjId || currentProjectId;
    if (finalProjId && !params.get("projectId")) {
      params.set("projectId", finalProjId);
    }
    if (location.pathname === "/main-editor") {
      navigate(`${location.pathname}?${params.toString()}`);
    } else {
      navigate(`/main-editor?${params.toString()}`);
    }
  };

  // ── 2. Early returns (AFTER all hooks have executed) ──────────
  if (isOutsideProject) {
    return null;
  }

  if (!hasActiveProcess && !recentlyCompleted) {
    return null;
  }

  const { analysis, suggestion, bulkApply } = processes;

  const isMatchingProject = (proc) => {
    if (!proc) return false;
    if (!proc.projectId) return true;
    if (!currentProjectId) return true;
    return proc.projectId === currentProjectId;
  };

  // Determine current active item or recently completed item to show
  let content = null;

  if (suggestion.isGenerating && isMatchingProject(suggestion)) {
    const total = suggestion.totalFiles || 1;
    const completed = suggestion.completedFiles || 0;
    const pct = Math.min(100, Math.round((completed / total) * 100));

    content = {
      type: "suggestion",
      targetType: suggestion.type || "unit",
      processKey: "suggestion",
      badgeColor: "#38bdf8",
      borderColor: "rgba(56, 189, 248, 0.4)",
      glowColor: "rgba(56, 189, 248, 0.15)",
      icon: <Sparkles size={16} className="text-sky-400 animate-pulse" />,
      title: "Generating Inline Unit Tests",
      progressPct: pct,
      stats: `${completed}/${total} files (${pct}%)`,
      subtitle: suggestion.currentFile ? `Analyzing: ${suggestion.currentFile}` : suggestion.message,
      actionLabel: "View in Coverage",
      onAction: () => navigateToCoverage(suggestion.type || "unit", suggestion.projectId),
      onDismiss: () => dismissProcess("suggestion"),
    };
  } else if (analysis.isRunning && isMatchingProject(analysis)) {
    content = {
      type: "analysis",
      targetType: analysis.type || "unit",
      processKey: "analysis",
      badgeColor: "#a855f7",
      borderColor: "rgba(168, 85, 247, 0.4)",
      glowColor: "rgba(168, 85, 247, 0.15)",
      icon: <Activity size={16} className="text-purple-400 animate-spin" />,
      title: "Running Coverage Analysis",
      progressPct: Math.max(10, analysis.progress || 0),
      stats: `${Math.max(10, analysis.progress || 0)}%`,
      subtitle: analysis.step || "Running test suites in background...",
      actionLabel: "View in Coverage",
      onAction: () => navigateToCoverage(analysis.type || "unit", analysis.projectId),
      onDismiss: () => dismissProcess("analysis"),
    };
  } else if (bulkApply.isApplying && isMatchingProject(bulkApply)) {
    // Bidirectional synchronization guard: extract [X/N] from step if present
    const stepMatch = typeof bulkApply.step === "string" ? bulkApply.step.match(/\[(\d+)\/(\d+)\]/) : null;
    const currentStepNum = stepMatch ? parseInt(stepMatch[1], 10) : null;
    const totalStepNum = stepMatch ? parseInt(stepMatch[2], 10) : null;

    const resolvedCompleted = currentStepNum !== null ? currentStepNum : (bulkApply.completedCount || 0);
    const resolvedTotal = totalStepNum !== null ? totalStepNum : (bulkApply.totalFiles || bulkApply.totalCount || 0);

    let statsText = bulkApply.stats;
    if (stepMatch && currentStepNum !== null && totalStepNum !== null) {
      statsText = `${currentStepNum}/${totalStepNum}`;
    } else if (!statsText) {
      statsText = resolvedTotal > 0 ? `${resolvedCompleted}/${resolvedTotal}` : "Applying...";
    }

    let progressPct = bulkApply.progressPct;
    if (stepMatch && currentStepNum !== null && totalStepNum !== null && totalStepNum > 0) {
      // Calculate true proportional percentage with a visual minimum of 4%
      progressPct = Math.min(100, Math.max(4, Math.round((currentStepNum / totalStepNum) * 100)));
    } else if (progressPct === undefined || progressPct === null) {
      progressPct = resolvedTotal > 0
        ? Math.min(100, Math.max(4, Math.round((resolvedCompleted / resolvedTotal) * 100)))
        : null;
    }

    const titleText = bulkApply.totalFiles && bulkApply.totalSugs && bulkApply.totalFiles > 1
      ? `Applying ${bulkApply.totalSugs} Test Suggestions (${bulkApply.totalFiles} Files)`
      : `Applying ${bulkApply.totalSugs || bulkApply.totalCount || ""} Test Suggestions`;

    content = {
      type: "bulkApply",
      targetType: bulkApply.type || "unit",
      processKey: "bulkApply",
      badgeColor: "#22c55e",
      borderColor: "rgba(34, 197, 94, 0.4)",
      glowColor: "rgba(34, 197, 94, 0.15)",
      icon: <Zap size={16} className="text-green-400 animate-bounce" />,
      title: titleText,
      progressPct: progressPct,
      stats: statsText,
      subtitle: bulkApply.step || "Writing to disk & running test verification...",
      actionLabel: "View in Coverage",
      onAction: () => navigateToCoverage(bulkApply.type || "unit", bulkApply.projectId),
      onDismiss: () => dismissProcess("bulkApply"),
    };
  } else if (bulkApply.completedAt && isMatchingProject(bulkApply) && Date.now() - bulkApply.completedAt < 4000) {
    content = {
      type: "completed_bulkApply",
      targetType: bulkApply.type || "unit",
      processKey: "bulkApply",
      badgeColor: "#22c55e",
      borderColor: "rgba(34, 197, 94, 0.5)",
      glowColor: "rgba(34, 197, 94, 0.2)",
      icon: <CheckCircle2 size={16} className="text-green-400" />,
      title: "Test Application Complete",
      progressPct: 100,
      stats: "Done",
      subtitle: bulkApply.step || "✓ Successfully applied test suggestions and updated coverage!",
      actionLabel: "View in Coverage",
      onAction: () => {
        navigateToCoverage(bulkApply.type || "unit", bulkApply.projectId);
        dismissProcess("bulkApply");
      },
      onDismiss: () => dismissProcess("bulkApply"),
    };
  } else if (suggestion.completedMessage && suggestion.completedAt && isMatchingProject(suggestion) && Date.now() - suggestion.completedAt < 4000) {
    content = {
      type: "completed_suggestion",
      targetType: suggestion.type || "unit",
      processKey: "suggestion",
      badgeColor: "#22c55e",
      borderColor: "rgba(34, 197, 94, 0.5)",
      glowColor: "rgba(34, 197, 94, 0.2)",
      icon: <CheckCircle2 size={16} className="text-green-400" />,
      title: "Test Generation Complete",
      progressPct: 100,
      stats: "Done",
      subtitle: suggestion.completedMessage,
      actionLabel: "View & Apply All",
      onAction: () => {
        navigateToCoverage(suggestion.type || "unit", suggestion.projectId);
        dismissProcess("suggestion");
      },
      onDismiss: () => dismissProcess("suggestion"),
    };
  } else if (analysis.error && analysis.completedAt && isMatchingProject(analysis) && Date.now() - analysis.completedAt < 5000) {
    content = {
      type: "error_analysis",
      targetType: analysis.type || "unit",
      processKey: "analysis",
      badgeColor: "#ef4444",
      borderColor: "rgba(239, 68, 68, 0.5)",
      glowColor: "rgba(239, 68, 68, 0.2)",
      icon: <AlertTriangle size={16} className="text-red-400" />,
      title: "Coverage Analysis Error",
      progressPct: null,
      stats: "Failed",
      subtitle: analysis.error,
      actionLabel: "View Details",
      onAction: () => {
        navigateToCoverage(analysis.type || "unit", analysis.projectId);
        dismissProcess("analysis");
      },
      onDismiss: () => dismissProcess("analysis"),
    };
  } else if (analysis.completedAt && !analysis.error && isMatchingProject(analysis) && Date.now() - analysis.completedAt < 4000) {
    content = {
      type: "completed_analysis",
      targetType: analysis.type || "unit",
      processKey: "analysis",
      badgeColor: "#22c55e",
      borderColor: "rgba(34, 197, 94, 0.5)",
      glowColor: "rgba(34, 197, 94, 0.2)",
      icon: <CheckCircle2 size={16} className="text-green-400" />,
      title: "Analysis Succeeded",
      progressPct: 100,
      stats: "100%",
      subtitle: "Fresh coverage metrics updated and ready to view.",
      actionLabel: "View Results",
      onAction: () => {
        navigateToCoverage(analysis.type || "unit", analysis.projectId);
        dismissProcess("analysis");
      },
      onDismiss: () => dismissProcess("analysis"),
    };
  }

  if (!content) return null;

  // Hide the floating indicator when already viewing the Unit Test workspace,
  // which renders its own inline progress bar, logs, and cancel controls.
  if (
    currentTab === "coverage" &&
    currentCoverageType === "unit" &&
    content.targetType === "unit"
  ) {
    return null;
  }

  return (
    <div
      style={{
        position: "fixed",
        bottom: 78,
        right: 24,
        zIndex: 9999,
        maxWidth: minimized ? 260 : 380,
        width: "calc(100vw - 48px)",
        background: "rgba(11, 15, 25, 0.95)",
        backdropFilter: "blur(14px)",
        WebkitBackdropFilter: "blur(14px)",
        border: `1px solid ${content.borderColor}`,
        boxShadow: `0 12px 32px rgba(0, 0, 0, 0.6), 0 0 20px ${content.glowColor}`,
        borderRadius: 12,
        overflow: "hidden",
        transition: "all 0.25s cubic-bezier(0.16, 1, 0.3, 1)",
      }}
    >
      {/* Header bar */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "10px 14px",
          background: "rgba(255, 255, 255, 0.03)",
          borderBottom: minimized ? "none" : "1px solid rgba(255, 255, 255, 0.06)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          {content.icon}
          <span
            style={{
              fontSize: 12,
              fontWeight: 700,
              color: "#f1f5f9",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {content.title}
          </span>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <span
            style={{
              fontSize: 10,
              fontWeight: 700,
              padding: "1px 6px",
              borderRadius: 10,
              background: `${content.badgeColor}22`,
              color: content.badgeColor,
              border: `1px solid ${content.badgeColor}44`,
            }}
          >
            {content.stats}
          </span>

          <button
            onClick={() => setMinimized((m) => !m)}
            style={{
              background: "transparent",
              border: "none",
              color: "#94a3b8",
              cursor: "pointer",
              padding: 2,
              display: "flex",
              alignItems: "center",
              transition: "color 0.15s ease",
            }}
            className="hover:text-white"
            title={minimized ? "Expand" : "Minimize"}
          >
            {minimized ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>

          {/* Close button: ALWAYS present so user can dismiss anytime */}
          <button
            onClick={() => {
              if (content.onDismiss) {
                content.onDismiss();
              } else if (content.processKey) {
                dismissProcess(content.processKey);
              } else {
                dismissAll();
              }
            }}
            style={{
              background: "transparent",
              border: "none",
              color: "#94a3b8",
              cursor: "pointer",
              padding: 2,
              display: "flex",
              alignItems: "center",
              transition: "color 0.15s ease, transform 0.1s ease",
            }}
            className="hover:text-red-400 hover:scale-110 active:scale-95"
            title="Dismiss notification"
            aria-label="Close process indicator"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* Expanded Body */}
      {!minimized && (
        <div style={{ padding: "12px 14px", display: "flex", flexDirection: "column", gap: 10 }}>
          {/* Subtitle / Current file */}
          <div
            style={{
              fontSize: 11,
              color: "#94a3b8",
              lineHeight: 1.4,
              overflow: "hidden",
              textOverflow: "ellipsis",
              display: "-webkit-box",
              WebkitLineClamp: 2,
              WebkitBoxOrient: "vertical",
            }}
          >
            {content.subtitle}
          </div>

          {/* Progress bar */}
          {content.progressPct !== null && (
            <div
              style={{
                height: 4,
                width: "100%",
                background: "rgba(255, 255, 255, 0.08)",
                borderRadius: 9999,
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  height: "100%",
                  width: `${content.progressPct}%`,
                  background: content.badgeColor,
                  borderRadius: 9999,
                  transition: "width 0.35s ease",
                }}
              />
            </div>
          )}

          {/* Action Button */}
          <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 2 }}>
            <button
              onClick={content.onAction}
              style={{
                padding: "5px 12px",
                background: `${content.badgeColor}22`,
                border: `1px solid ${content.badgeColor}66`,
                borderRadius: 6,
                color: "#ffffff",
                fontSize: 11,
                fontWeight: 600,
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                gap: 5,
                transition: "all 0.15s ease",
              }}
              className="hover:brightness-125"
            >
              <span>{content.actionLabel}</span>
              <ArrowRight size={12} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

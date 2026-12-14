import {
  attachSocketAuthRecovery,
  getAccessToken,
  socketAuth,
} from "../../../lib/authSession.js";
import { deriveLiveRunState, contiguousCursor } from "./systemLiveRunModel.js";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  buildScenarioSteps,
  findActiveStepForFrame,
  normalizeScenarioOutcome,
  normalizeLiveTestFile,
  buildReplayScenarioSegments,
  compactReplayFrames,
} from "./systemLiveRunModel.js";
import { useMemo } from "react";
import { io } from "socket.io-client";
import {
  Monitor,
  Square,
  CheckCircle2,
  XCircle,
  Loader2,
  AlertCircle,
  Play,
  RotateCcw,
  Pause,
  Rewind,
  FastForward,
  ChevronDown,
  ChevronRight,
} from "lucide-react";
import {
  systemEvidenceRequest,
  getSystemRunArtifact,
} from "../../../services/systemTest.service.js";
import {
  cancelJobApi,
  getJobDetailApi,
} from "../../../services/job.service.js";
import { useProjectAccess } from "../../../hooks/useProjectAccess";
import { useAuth } from "../../../hooks/useAuth";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Hint } from "../../ui/tooltip";
import LiveFrameCanvas from "./LiveFrameCanvas.jsx";
import { TEST_UI } from "../shared/testingUiTokens.js";

const socketUrl = import.meta.env.VITE_SOCKET_URL || "http://localhost:5000";

const scenarioEvent =
  /^SCENARIO_(?:QUEUED|PENDING|STARTED|ENDED|PASSED|FAILED)$/;
const runEvent = /^(?:ASSESSMENT|RUN)_(?:STARTED|ENDED)$/;
const internalStep =
  /^(?:(?:create|close) (?:context|page)\b|launch browser\b|fixture:|_covai)/i;
const terminalJobStatuses = [
  "SUCCESS",
  "COMPLETED",
  "FAILED",
  "CANCELED",
  "CANCELLED",
];

function frameToBlob(frame, mime = "image/jpeg") {
  if (!frame) return null;
  if (frame instanceof Blob) return frame;
  if (frame instanceof ArrayBuffer || ArrayBuffer.isView(frame)) {
    return new Blob([frame], { type: mime });
  }
  if (typeof frame === "object" && Array.isArray(frame?.data)) {
    return new Blob([new Uint8Array(frame.data)], { type: mime });
  }
  if (typeof frame === "string") {
    const separator = frame.startsWith("data:") ? frame.indexOf(",") : -1;
    const base64 = separator >= 0 ? frame.slice(separator + 1) : frame;
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }
  return null;
}

function formatSec(ms = 0) {
  const sec = Math.max(0, Number(ms) || 0) / 1000;
  return `${sec.toFixed(1)}s`;
}

function assessmentState(record) {
  return {
    id: record.id,
    jobId: record.jobId,
    snapshotId: record.snapshotId,
    status: record.status,
    failed: record.reportJson?.runs?.some(
      (run) => run.testRun?.status === "FAILED" || run.testRun?.failedTests > 0,
    ),
  };
}

function summarizeScenarios(
  events,
  runIndex,
  fallbackPlanned = null,
  completedScenarios = null,
) {
  const runEvents = events.filter(
    (event) => Number(event.runIndex || 1) === Number(runIndex),
  );
  const start = runEvents.find(
    (event) => event.type === "RUN_STARTED",
  )?.payloadJson;
  const end = runEvents.findLast((event) => event.type === "RUN_ENDED");
  const summary = { ...start, ...end?.payloadJson };
  const planned =
    Array.isArray(start?.scenarios) && start.scenarios.length > 0
      ? start.scenarios
      : fallbackPlanned;
  const scenarios = new Map();
  const keysByTitle = new Map();

  function update(title, rawFile, event) {
    if (!title) return;
    const file = normalizeLiveTestFile(rawFile);
    const key = file ? `${file} › ${title}` : keysByTitle.get(title) || title;
    const previous = scenarios.get(key) || scenarios.get(title);
    if (file && previous?.key === title) scenarios.delete(title);
    const row = {
      status: "pending",
      ...previous,
      key,
      title,
      ...(file ? { filePath: file } : {}),
    };
    if (event?.type === "SCENARIO_STARTED") {
      row.status = "running";
      row.startedAt = event.createdAt;
      row.endedAt = undefined;
      row.duration = undefined;
    } else if (event?.type === "STEP_ENDED") {
      const payload = event.payloadJson || {};
      if (payload.errorMessage && !row.errorMessage) {
        row.errorMessage = String(payload.errorMessage);
        row.failureStep = payload.stepTitle || row.failureStep;
      }
    } else if (event && /^SCENARIO_(?:ENDED|PASSED|FAILED)$/.test(event.type)) {
      const payload = event.payloadJson || {};
      const mappedOutcome = normalizeScenarioOutcome(
        event.type,
        payload.status,
      );
      if (mappedOutcome === "passed" || mappedOutcome === "failed") {
        row.status = mappedOutcome;
      } else if (row.status === "running") {
        row.status = "pending";
      }
      row.duration = payload.durationMs ?? payload.duration ?? row.duration;
      row.endedAt = event.createdAt || row.endedAt;
      if (payload.errorMessage) {
        row.errorMessage = String(payload.errorMessage);
      } else if (
        mappedOutcome === "failed" &&
        !row.errorMessage &&
        String(payload.status || "").toUpperCase() === "TIMEDOUT"
      ) {
        row.errorMessage = "Scenario timed out.";
      }
    }
    scenarios.set(key, row);
    keysByTitle.set(title, key);
  }

  if (Array.isArray(planned)) {
    for (const scenario of planned) {
      if (typeof scenario === "string") update(scenario);
      else update(scenario?.title, scenario?.testFile);
    }
  }

  for (const event of runEvents) {
    if (!scenarioEvent.test(event.type) && event.type !== "STEP_ENDED")
      continue;
    if (!event.payloadJson?.title) continue;
    update(
      event.payloadJson.title,
      event.payloadJson.testFile ||
        event.payloadJson.filePath ||
        event.testFile,
      event,
    );
  }

  if (Array.isArray(completedScenarios)) {
    for (const cs of completedScenarios) {
      const title = cs?.title;
      if (!title) continue;
      const mapped = normalizeScenarioOutcome("SCENARIO_ENDED", cs?.status);
      const file = normalizeLiveTestFile(cs?.testFile || "");
      const key = file ? `${file} › ${title}` : keysByTitle.get(title) || title;
      const existing = scenarios.get(key) || scenarios.get(title);
      if (existing) {
        if (
          (existing.status === "pending" || existing.status === "running") &&
          (mapped === "passed" || mapped === "failed")
        ) {
          existing.status = mapped;
        }
        if (
          !existing.errorMessage &&
          Array.isArray(cs?.failureMessages) &&
          cs.failureMessages.length > 0
        ) {
          existing.errorMessage = String(cs.failureMessages[0]);
        }
        if (cs?.failureStep && !existing.failureStep)
          existing.failureStep = cs.failureStep;
        if (
          Number.isFinite(cs?.durationMs) &&
          !Number.isFinite(existing.duration)
        )
          existing.duration = cs.durationMs;
      }
    }
  }

  const rows = [...scenarios.values()];
  const passed = rows.filter((scenario) => scenario.status === "passed").length;
  const failed = rows.filter((scenario) => scenario.status === "failed").length;
  const total =
    Number(
      summary?.totalScenarios ??
        summary?.totalTests ??
        summary?.scenarioCount ??
        summary?.total,
    ) ||
    (Array.isArray(planned) ? planned.length : 0) ||
    (end ? rows.length : 0);
  return {
    rows,
    passed,
    failed,
    total: total ? Math.max(total, rows.length) : 0,
  };
}

function BrowserViewer({
  canvasRef,
  checkpoint,
  live,
  ended,
  coverageOnlyRunning = false,
  recordedFrames = [],
  scenarioSegments = [],
  replaying = false,
  replayIndex = -1,
  replaySpeed = 1,
  inspectedStep = null,
  inspectedFailure = null,
  onToggleReplay = null,
  onStepBack = null,
  onStepForward = null,
  onChangeReplaySpeed = null,
  onScrubFrame = null,
  onShowLatest = null,
}) {
  const [stats, setStats] = useState({
    url: "about:blank",
    fps: 0,
    hasFrame: false,
  });
  const totalFrames = recordedFrames.length;
  const activeIdx =
    replayIndex >= 0 && replayIndex < totalFrames
      ? replayIndex
      : totalFrames > 0
        ? totalFrames - 1
        : -1;
  const activeFrame = activeIdx >= 0 ? recordedFrames[activeIdx] : null;
  const totalRelMs =
    totalFrames > 0 ? recordedFrames[totalFrames - 1].relMs || 0 : 0;
  const currentRelMs = activeFrame?.relMs || 0;
  const activeSegment =
    activeIdx >= 0
      ? scenarioSegments.find(
          (seg) =>
            activeIdx >= seg.startFrameIndex && activeIdx <= seg.endFrameIndex,
        ) || null
      : null;
  const isAtScenarioBoundary = Boolean(
    !live &&
    activeSegment &&
    activeSegment.totalScenarios > 1 &&
    replayIndex >= 0 &&
    activeIdx - activeSegment.startFrameIndex <= 2,
  );
  const displayUrl =
    !live && activeFrame?.url && activeFrame.url !== "about:blank"
      ? activeFrame.url
      : stats.url;

  return (
    <div className="min-w-0 lg:col-span-8">
      <div className="flex h-9 min-w-0 items-center gap-2 rounded-t-lg border border-[var(--color-border)] bg-[var(--color-surface-secondary)] px-2.5 sm:gap-3 sm:px-3">
        <span aria-hidden="true" className="flex shrink-0 gap-1">
          <span className="size-2 rounded-full bg-[var(--color-text-muted)]/50" />
          <span className="size-2 rounded-full bg-[var(--color-text-muted)]/50" />
          <span className="size-2 rounded-full bg-[var(--color-text-muted)]/50" />
        </span>
        <input
          aria-label="Current browser URL"
          readOnly
          value={displayUrl}
          title={displayUrl}
          className="h-6 min-w-0 flex-1 truncate rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2 text-xs text-[var(--color-text-secondary)]"
        />
        {!live && activeSegment && activeSegment.totalScenarios > 1 && (
          <span
            title={activeSegment.scenarioTitle}
            className="hidden sm:inline-flex max-w-[230px] shrink-0 items-center gap-1.5 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-0.5 text-[11px] font-mono tabular-nums text-[var(--color-text-secondary)]"
          >
            <span
              className={`size-1.5 shrink-0 rounded-full ${
                activeSegment.status === "failed"
                  ? "bg-[var(--color-danger)]"
                  : activeSegment.status === "passed"
                    ? "bg-emerald-500"
                    : "bg-[var(--color-text-muted)]"
              }`}
            />
            <span className="shrink-0 font-semibold text-[var(--color-text)]">
              {activeSegment.scenarioIndex}/{activeSegment.totalScenarios}
            </span>
            <span className="truncate">{activeSegment.scenarioTitle}</span>
          </span>
        )}
        {coverageOnlyRunning ? (
          <Badge variant="secondary">Coverage Mode</Badge>
        ) : replaying ? (
          <Badge variant="default" className="font-mono tabular-nums">
            <span
              className="size-1.5 rounded-full bg-current motion-safe:animate-pulse"
              aria-hidden="true"
            />
            REPLAY · {formatSec(currentRelMs)} / {formatSec(totalRelMs)}
          </Badge>
        ) : inspectedStep && !live ? (
          <Badge
            variant="secondary"
            className="max-w-[200px] truncate"
            title={inspectedStep.stepTitle}
          >
            STEP · {inspectedStep.stepTitle}
          </Badge>
        ) : (
          (live || ended) && (
            <Badge
              variant={live ? "danger" : "secondary"}
              className={live ? "text-[var(--color-danger)]" : ""}
            >
              {live && (
                <span
                  className="size-1.5 rounded-full bg-current motion-safe:animate-pulse"
                  aria-hidden="true"
                />
              )}
              {live ? "LIVE" : "Ended"}
            </Badge>
          )
        )}
        {live && stats.fps > 0 && (
          <span className="shrink-0 text-xs tabular-nums text-[var(--color-text-muted)]">
            {stats.fps} fps
          </span>
        )}
      </div>
      <div className="relative h-[clamp(250px,calc(100vh-345px),490px)] w-full overflow-hidden border-x border-b border-[var(--color-border)] bg-neutral-950 rounded-b-lg">
        {coverageOnlyRunning ? (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-neutral-950/95 px-6 text-center text-sm text-neutral-300">
            <Monitor
              size={22}
              aria-hidden="true"
              className="text-[var(--color-text-muted)]"
            />
            <span className="font-medium text-neutral-100">
              Coverage Mode (Watch OFF) is running
            </span>
            <span className="max-w-md text-xs text-neutral-400">
              Tests run headless at full speed to measure code coverage without
              live browser streaming. Turn Watch Mode ON in the header to watch
              & replay step-by-step UI.
            </span>
          </div>
        ) : (
          !stats.hasFrame &&
          (checkpoint?.url ? (
            <div className="absolute inset-0 grid place-items-center">
              <img
                src={checkpoint.url}
                alt={`Browser checkpoint: ${checkpoint.title || "Scenario execution"}`}
                className="absolute inset-0 m-auto max-h-full max-w-full object-contain"
              />
              <div className="absolute inset-x-2 bottom-2 flex justify-between gap-2 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1 text-xs text-[var(--color-text)]">
                <span className="truncate">
                  Captured: {checkpoint.title || "Current Step"}
                </span>
                <span className="shrink-0 tabular-nums text-[var(--color-text-muted)]">
                  {checkpoint.time}
                </span>
              </div>
            </div>
          ) : (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center text-sm text-neutral-300">
              <Monitor size={22} aria-hidden="true" />
              <span>
                {live
                  ? "Waiting for the browser…"
                  : "Enable Watch Mode and click Run Watch to watch & replay UI steps here"}
              </span>
            </div>
          ))
        )}
        <div className="absolute inset-0 flex items-center justify-center overflow-hidden">
          <LiveFrameCanvas ref={canvasRef} onFrameStats={setStats} />
        </div>
        {isAtScenarioBoundary && (
          <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex items-center justify-between gap-2 border-b border-[var(--color-border)] bg-[var(--color-surface)]/95 px-3 py-1.5 text-[11px] font-mono text-[var(--color-text)]">
            <span className="flex min-w-0 items-center gap-2 truncate">
              <span
                className={`size-2 shrink-0 rounded-full ${
                  activeSegment.status === "failed"
                    ? "bg-[var(--color-danger)]"
                    : activeSegment.status === "passed"
                      ? "bg-emerald-500"
                      : "bg-[var(--color-text-muted)]"
                }`}
              />
              <span className="shrink-0 font-semibold text-[var(--color-primary)]">
                Test {activeSegment.scenarioIndex}/
                {activeSegment.totalScenarios}
              </span>
              <span className="truncate text-[var(--color-text-secondary)]">
                {activeSegment.scenarioTitle}
              </span>
            </span>
            <span className="shrink-0 uppercase text-[10px] text-[var(--color-text-muted)]">
              {activeSegment.status}
            </span>
          </div>
        )}
        {!live &&
          (inspectedStep?.errorMessage || inspectedFailure?.errorMessage) && (
            <div className="absolute inset-x-0 bottom-0 z-10 max-h-28 overflow-y-auto border-t border-[var(--color-danger)]/40 bg-[var(--color-surface)]/95 px-3 py-2 text-[11px] font-mono text-[var(--color-danger)]">
              <div className="mb-0.5 flex items-center gap-1.5 font-semibold text-[var(--color-danger)]">
                <XCircle size={12} className="shrink-0" />
                <span className="truncate">
                  {inspectedFailure?.title ||
                    inspectedStep?.scenarioTitle ||
                    "Scenario failure"}
                  {inspectedStep?.stepTitle
                    ? ` · ${inspectedStep.stepTitle}`
                    : ""}
                </span>
              </div>
              <div className="whitespace-pre-wrap break-words text-[10px] leading-relaxed text-[var(--color-text-secondary)]">
                {inspectedStep?.errorMessage || inspectedFailure?.errorMessage}
              </div>
            </div>
          )}
      </div>
      {!live && !coverageOnlyRunning && totalFrames > 0 && (
        <div className="mt-2 space-y-1.5 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 py-1.5 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={onStepBack}
              disabled={replayIndex === 0}
              className={`${TEST_UI.btnSecondary} !px-2 disabled:opacity-40`}
              title="Rewind (<<)"
              aria-label="Rewind"
            >
              <Rewind size={12} />
            </button>
            <button
              type="button"
              onClick={onToggleReplay}
              className={`${TEST_UI.btnSecondary} !px-2.5`}
              title={replaying ? "Pause (||)" : "Play Replay (|>)"}
              aria-label={replaying ? "Pause" : "Play"}
            >
              {replaying ? (
                <Pause size={12} fill="currentColor" />
              ) : (
                <Play size={12} fill="currentColor" />
              )}
              <span>{replaying ? "Pause" : "Play"}</span>
            </button>
            <button
              type="button"
              onClick={onStepForward}
              disabled={replayIndex >= totalFrames - 1}
              className={`${TEST_UI.btnSecondary} !px-2 disabled:opacity-40`}
              title="Fast forward (>>)"
              aria-label="Fast forward"
            >
              <FastForward size={12} />
            </button>

            <input
              type="range"
              aria-label="Replay timeline"
              min={0}
              max={Math.max(0, totalFrames - 1)}
              value={
                replayIndex >= 0
                  ? Math.min(replayIndex, totalFrames - 1)
                  : totalFrames - 1
              }
              onChange={(e) => onScrubFrame?.(Number(e.target.value))}
              className="mx-1 h-1.5 min-w-24 flex-1 cursor-pointer accent-[var(--color-primary)]"
            />
            <span className="shrink-0 font-mono tabular-nums text-[var(--color-text-muted)]">
              {formatSec(currentRelMs)} / {formatSec(totalRelMs)}
            </span>
            <div
              role="group"
              aria-label="Replay speed"
              className="inline-flex items-center rounded border border-[var(--color-border)] bg-[var(--color-bg)] p-0.5 font-mono text-[10px]"
            >
              {[0.5, 1, 1.5, 2].map((spd) => (
                <button
                  key={spd}
                  type="button"
                  onClick={() => onChangeReplaySpeed?.(spd)}
                  className={`px-1.5 py-0.5 rounded transition-colors duration-150 cursor-pointer ${
                    replaySpeed === spd
                      ? "bg-[var(--color-surface-secondary)] text-[var(--color-text)] font-semibold"
                      : "text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
                  }`}
                >
                  {spd}x
                </button>
              ))}
            </div>
            {replayIndex >= 0 &&
              replayIndex < totalFrames - 1 &&
              !replaying && (
                <button
                  type="button"
                  onClick={onShowLatest}
                  className="rounded border border-[var(--color-border)] px-2 py-0.5 text-[11px] text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-secondary)] hover:text-[var(--color-text)] transition-colors duration-150 cursor-pointer"
                >
                  Latest
                </button>
              )}
          </div>
          {scenarioSegments.length > 1 && (
            <div
              className="flex h-5 w-full overflow-hidden rounded border border-[var(--color-border)] bg-[var(--color-bg)] font-mono text-[10px]"
              role="group"
              aria-label="Test scenario timeline segments"
            >
              {scenarioSegments.map((seg, sIdx) => {
                const isCurrent =
                  activeSegment?.scenarioIndex === seg.scenarioIndex;
                return (
                  <button
                    key={`${seg.scenarioKey}-${sIdx}`}
                    type="button"
                    onClick={() => onScrubFrame?.(seg.startFrameIndex)}
                    style={{ width: `${Math.max(seg.widthPct, 4)}%` }}
                    title={`Test ${seg.scenarioIndex}/${seg.totalScenarios}: ${seg.scenarioTitle} (${seg.status})`}
                    className={`flex min-w-0 items-center justify-center gap-1 px-1.5 transition-colors cursor-pointer ${
                      sIdx < scenarioSegments.length - 1
                        ? "border-r border-[var(--color-border-strong)]"
                        : ""
                    } ${
                      isCurrent
                        ? seg.status === "failed"
                          ? "bg-[var(--color-danger)]/20 text-[var(--color-danger)] font-semibold"
                          : "bg-[var(--color-primary)]/15 text-[var(--color-text)] font-semibold"
                        : "text-[var(--color-text-muted)] hover:bg-[var(--color-surface-secondary)] hover:text-[var(--color-text)]"
                    }`}
                  >
                    <span
                      className={`size-1.5 shrink-0 rounded-full ${
                        seg.status === "failed"
                          ? "bg-[var(--color-danger)]"
                          : seg.status === "passed"
                            ? "bg-emerald-500"
                            : "bg-[var(--color-text-muted)]"
                      }`}
                    />
                    <span className="truncate">T{seg.scenarioIndex}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function RunScenarios({
  scenarios,
  events,
  preparationLogs,
  finished,
  screenByScenario,
  stepsByScenario,
  hasRecordedFrames = false,
  activeStepId = null,
  activeStepScenarioKey = null,
  selectedFailureKey = null,
  onSelectStep = null,
  onSelectScenario = null,
}) {
  const panel = useRef(null);
  const runningRow = useRef(null);
  const log = useRef(null);
  const followsLatest = useRef(true);
  const [logOpen, setLogOpen] = useState(false);
  const [showInternalSteps, setShowInternalSteps] = useState(false);
  const [expandedKeys, setExpandedKeys] = useState(() => new Set());
  const activeKey = finished
    ? undefined
    : scenarios.findLast((row) => row.status === "running")?.key;
  const recentEvents = logOpen ? events.slice(-300) : [];
  const visibleEvents = showInternalSteps
    ? recentEvents
    : recentEvents.filter(
        (event) =>
          runEvent.test(event.type) ||
          scenarioEvent.test(event.type) ||
          !internalStep.test(
            event.payloadJson?.stepTitle || event.payloadJson?.title,
          ),
      );

  const toggleScenarioExpanded = (row, scenarioSteps) => {
    const canExpand =
      scenarioSteps.length > 0 ||
      row.status === "failed" ||
      Boolean(row.errorMessage);
    if (canExpand) {
      setExpandedKeys((prev) => {
        const next = new Set(prev);
        if (next.has(row.key)) next.delete(row.key);
        else next.add(row.key);
        return next;
      });
    }
    if (typeof onSelectScenario === "function") {
      onSelectScenario(row, scenarioSteps);
    }
  };

  useEffect(() => {
    if (!runningRow.current || !panel.current) return;
    const row = runningRow.current.getBoundingClientRect();
    const viewport = panel.current.getBoundingClientRect();
    if (row.top < viewport.top)
      panel.current.scrollBy(0, row.top - viewport.top);
    else if (row.bottom > viewport.bottom)
      panel.current.scrollBy(0, row.bottom - viewport.bottom);
  }, [activeKey, activeStepScenarioKey]);

  const latestSequence = recentEvents.at(-1)?.sequence;
  useEffect(() => {
    if (logOpen && log.current && followsLatest.current)
      log.current.scrollTop = log.current.scrollHeight;
  }, [
    logOpen,
    latestSequence,
    preparationLogs.length,
    showInternalSteps,
  ]);

  return (
    <div className="relative min-w-0 lg:col-span-4">
      <aside
        ref={panel}
        className="max-h-[clamp(290px,calc(100vh-295px),540px)] overflow-y-auto rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] lg:h-[clamp(290px,calc(100vh-295px),540px)]"
      >
        <h2 className="px-3 py-2.5 text-sm font-semibold">Scenarios</h2>
        {scenarios.length > 0 ? (
          (() => {
            const groupedByScreen = [];
            const groupMap = new Map();
            for (const row of scenarios) {
              const screenLabel =
                row.screenLabel ||
                screenByScenario?.get(`${row.filePath || ""}::${row.title}`) ||
                screenByScenario?.get(row.title) ||
                row.filePath ||
                "Scenarios";
              let bucket = groupMap.get(screenLabel);
              if (!bucket) {
                bucket = { screenLabel, rows: [] };
                groupMap.set(screenLabel, bucket);
                groupedByScreen.push(bucket);
              }
              bucket.rows.push(row);
            }

            return (
              <div className="space-y-2.5 px-2 pb-2">
                {groupedByScreen.map((bucket) => {
                  const passedCount = bucket.rows.filter(
                    (r) => r.status === "passed",
                  ).length;
                  return (
                    <div key={bucket.screenLabel} className="space-y-1">
                      <div className="flex items-center justify-between gap-2 rounded bg-[var(--color-canvas)]/70 px-2 py-1 text-[11px] font-medium text-[var(--color-text-secondary)]">
                        <span
                          className="min-w-0 truncate"
                          title={bucket.screenLabel}
                        >
                          {bucket.screenLabel}
                        </span>
                        <span className="shrink-0 font-mono tabular-nums text-[var(--color-text-muted)]">
                          {passedCount}/{bucket.rows.length}
                        </span>
                      </div>
                      <ul className="space-y-0.5 pl-1">
                        {bucket.rows.map((row) => {
                          const status =
                            finished && row.status === "running"
                              ? "pending"
                              : row.status;
                          const duration =
                            row.duration ??
                            (row.endedAt && row.startedAt
                              ? new Date(row.endedAt) - new Date(row.startedAt)
                              : undefined);
                          const active = row.key === activeKey;
                          const scenarioSteps =
                            stepsByScenario?.get(row.key) ||
                            stepsByScenario?.get(row.title) ||
                            [];
                          const hasDetails =
                            scenarioSteps.length > 0 ||
                            status === "failed" ||
                            Boolean(row.errorMessage);
                          const isStepFocused = Boolean(
                            (activeStepScenarioKey &&
                              (activeStepScenarioKey === row.key ||
                                activeStepScenarioKey === row.title)) ||
                            (selectedFailureKey &&
                              selectedFailureKey === row.key),
                          );
                          const stepsOpen =
                            hasDetails &&
                            (active ||
                              isStepFocused ||
                              expandedKeys.has(row.key) ||
                              (scenarios.length === 1 && finished));
                          const displayError =
                            row.errorMessage ||
                            scenarioSteps.find((st) => st.errorMessage)
                              ?.errorMessage ||
                            null;
                          return (
                            <li
                              key={row.key}
                              ref={active || isStepFocused ? runningRow : null}
                              className="space-y-1"
                            >
                              <button
                                type="button"
                                onClick={() =>
                                  hasDetails &&
                                  toggleScenarioExpanded(row, scenarioSteps)
                                }
                                className={`flex w-full min-w-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs transition-colors duration-150 ${
                                  active || isStepFocused
                                    ? status === "failed"
                                      ? "bg-[var(--color-danger)]/10 ring-1 ring-[var(--color-danger)]/35"
                                      : "bg-[var(--color-primary)]/10"
                                    : hasDetails
                                      ? "hover:bg-[var(--color-surface-secondary)]/60 cursor-pointer"
                                      : ""
                                }`}
                              >
                                {hasDetails && (
                                  <span
                                    className="shrink-0 text-[var(--color-text-muted)]"
                                    aria-hidden="true"
                                  >
                                    {stepsOpen ? (
                                      <ChevronDown size={12} />
                                    ) : (
                                      <ChevronRight size={12} />
                                    )}
                                  </span>
                                )}
                                <span
                                  className="grid size-4 shrink-0 place-items-center"
                                  role="img"
                                  aria-label={status}
                                >
                                  {status === "running" && (
                                    <Loader2
                                      size={14}
                                      className="animate-spin text-[var(--color-primary)]"
                                    />
                                  )}
                                  {status === "passed" && (
                                    <CheckCircle2
                                      size={14}
                                      className="text-emerald-600 dark:text-emerald-400"
                                    />
                                  )}
                                  {status === "failed" && (
                                    <XCircle
                                      size={14}
                                      className="text-[var(--color-danger)]"
                                    />
                                  )}
                                  {status === "pending" && (
                                    <span className="size-1.5 rounded-full bg-[var(--color-text-muted)]" />
                                  )}
                                </span>
                                <span
                                  className={`min-w-0 flex-1 truncate ${status === "failed" ? "text-[var(--color-danger)] font-medium" : ""}`}
                                  title={row.title}
                                >
                                  {row.title}
                                </span>
                                {scenarioSteps.length > 0 && (
                                  <span className="shrink-0 font-mono text-[10px] text-[var(--color-text-muted)]">
                                    {scenarioSteps.length}s
                                  </span>
                                )}
                                {Number.isFinite(duration) && duration >= 0 && (
                                  <span className="shrink-0 font-mono tabular-nums text-[var(--color-text-muted)]">
                                    {duration < 1000
                                      ? `${duration} ms`
                                      : `${(duration / 1000).toFixed(1)} s`}
                                  </span>
                                )}
                              </button>
                              {stepsOpen && (
                                <div className="space-y-1 border-l border-[var(--color-border)] ml-4 pl-2 pb-1">
                                  {scenarioSteps.length > 0 && (
                                    <ul className="space-y-0.5">
                                      {scenarioSteps.map((step) => {
                                        const isSelected =
                                          activeStepId === step.id;
                                        const clickable =
                                          typeof onSelectStep === "function" &&
                                          ((hasRecordedFrames &&
                                            step.frameIndex >= 0) ||
                                            step.status === "failed" ||
                                            Boolean(step.errorMessage));
                                        return (
                                          <li key={step.id}>
                                            <button
                                              type="button"
                                              disabled={!clickable}
                                              onClick={() =>
                                                clickable && onSelectStep(step)
                                              }
                                              title={
                                                clickable
                                                  ? `Click to view screen & details at step: ${step.stepTitle}`
                                                  : step.stepTitle
                                              }
                                              style={{
                                                paddingLeft: `${8 + Math.min(2, step.depth || 0) * 10}px`,
                                              }}
                                              className={`flex w-full min-w-0 items-center gap-1.5 rounded px-2 py-1 text-left text-[11px] transition-colors duration-150 ${
                                                isSelected
                                                  ? step.status === "failed"
                                                    ? "bg-[var(--color-danger)]/15 text-[var(--color-danger)] ring-1 ring-[var(--color-danger)]/40"
                                                    : "bg-[var(--color-primary)]/15 text-[var(--color-text)] ring-1 ring-[var(--color-primary)]/40"
                                                  : clickable
                                                    ? step.status === "failed"
                                                      ? "text-[var(--color-danger)] hover:bg-[var(--color-danger)]/10 cursor-pointer"
                                                      : "text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-secondary)] hover:text-[var(--color-text)] cursor-pointer"
                                                    : "text-[var(--color-text-muted)] cursor-default"
                                              }`}
                                            >
                                              <span className="grid size-3.5 shrink-0 place-items-center">
                                                {step.status === "running" && (
                                                  <Loader2
                                                    size={11}
                                                    className="animate-spin text-[var(--color-primary)]"
                                                  />
                                                )}
                                                {step.status === "passed" && (
                                                  <CheckCircle2
                                                    size={11}
                                                    className="text-emerald-600 dark:text-emerald-400"
                                                  />
                                                )}
                                                {step.status === "failed" && (
                                                  <XCircle
                                                    size={11}
                                                    className="text-[var(--color-danger)]"
                                                  />
                                                )}
                                              </span>
                                              <span className="min-w-0 flex-1 truncate">
                                                {step.stepTitle}
                                              </span>
                                              {Number.isFinite(
                                                step.durationMs,
                                              ) &&
                                                step.durationMs >= 0 && (
                                                  <span className="shrink-0 font-mono tabular-nums text-[10px] text-[var(--color-text-muted)]">
                                                    {step.durationMs < 1000
                                                      ? `${step.durationMs}ms`
                                                      : `${(step.durationMs / 1000).toFixed(1)}s`}
                                                  </span>
                                                )}
                                            </button>
                                          </li>
                                        );
                                      })}
                                    </ul>
                                  )}
                                  {status === "failed" && displayError && (
                                    <div className="rounded border border-[var(--color-danger)]/35 bg-[var(--color-danger)]/10 px-2 py-1.5 text-[10px] font-mono leading-relaxed text-rose-200 whitespace-pre-wrap break-words">
                                      {displayError}
                                    </div>
                                  )}
                                </div>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  );
                })}
              </div>
            );
          })()
        ) : (
          <p className="px-3 pb-3 text-xs text-[var(--color-text-muted)]">
            No scenarios recorded yet.
          </p>
        )}
        <details
          className="group border-t border-[var(--color-border)]"
          onToggle={(event) => setLogOpen(event.currentTarget.open)}
        >
          <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-xs font-medium [&::-webkit-details-marker]:hidden">
            <ChevronDown
              size={14}
              className="-rotate-90 text-[var(--color-text-muted)] group-open:rotate-0"
              aria-hidden="true"
            />
            Step log
          </summary>
          <label className="flex items-center gap-2 px-3 pb-2 text-xs text-[var(--color-text-secondary)]">
            <input
              type="checkbox"
              checked={showInternalSteps}
              onChange={(event) => setShowInternalSteps(event.target.checked)}
              className="accent-[var(--color-primary)]"
            />
            Show internal steps
          </label>
          <div
            ref={log}
            className="max-h-56 overflow-y-auto px-3 pb-2"
            onScroll={(event) => {
              const node = event.currentTarget;
              followsLatest.current =
                node.scrollHeight - node.scrollTop - node.clientHeight < 32;
            }}
          >
            {visibleEvents.length > 0 ? (
              <ol className="divide-y divide-[var(--color-border)]">
                {visibleEvents.map((event) => {
                  const payload = event.payloadJson || {};
                  const title =
                    payload.stepTitle ||
                    payload.title ||
                    payload.status ||
                    "Event recorded";
                  const detail = payload.errorMessage
                    ? `${title} · ${payload.errorMessage}`
                    : title;
                  return (
                    <li
                      key={event.sequence}
                      className="flex min-w-0 items-baseline gap-1.5 py-1 text-xs"
                      title={detail}
                    >
                      <span className="shrink-0 tabular-nums text-[var(--color-text-muted)]">
                        #{event.sequence} · Run {event.runIndex || 1}
                      </span>
                      <span className="shrink-0 text-[var(--color-text-secondary)]">
                        {event.type.replaceAll("_", " ").toLowerCase()}
                      </span>
                      <span
                        className={`truncate ${payload.stepTitle || event.type.includes("STEP") ? "font-mono" : ""} ${payload.errorMessage ? "text-[var(--color-danger)]" : ""}`}
                      >
                        {detail}
                      </span>
                    </li>
                  );
                })}
              </ol>
            ) : recentEvents.length === 0 && preparationLogs.length > 0 ? (
              <ol
                className="divide-y divide-[var(--color-border)]"
                aria-label="Preparation log"
              >
                {preparationLogs.map((entry) => (
                  <li
                    key={entry.id}
                    title={entry.message}
                    className={`flex min-w-0 gap-2 py-1 text-xs ${entry.level === "ERROR" ? "text-[var(--color-danger)]" : "text-[var(--color-text-secondary)]"}`}
                  >
                    <span className="shrink-0 tabular-nums text-[var(--color-text-muted)]">
                      {new Date(entry.time).toLocaleTimeString()}
                    </span>
                    <span className="truncate">{entry.message}</span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="py-1 text-xs text-[var(--color-text-muted)]">
                No steps to show.
              </p>
            )}
          </div>
        </details>
      </aside>
    </div>
  );
}

export default function SystemTestLiveRun({
  projectId,
  snapshotId,
  activeJobId,
  initialAssessmentId = null,
  completedJob = null,
  jobExecuting = false,
  specGroups = [],
  runningTests = false,
  isWatchRun = false,
  watchRecording = null,
  onWatchRecordingChange = null,
  selectedRunScope = null,
  plannedScenarios = [],
  onRunSelectedSuite = null,
  onRunAllSuite = null,
  onRunScenario = null,
}) {
  const access = useProjectAccess(projectId);
  const { userId } = useAuth();
  const [selectedCaseKey, setSelectedCaseKey] = useState("");
  const [jobActor, setJobActor] = useState(null);
  const [jobTestResult, setJobTestResult] = useState(null);
  const [accessRevoked, setAccessRevoked] = useState(false);
  const [assessment, setAssessment] = useState(null);
  const [storedEvents, setEvents] = useState([]);
  const [replaying, setReplaying] = useState(false);
  const [replayIndex, setReplayIndex] = useState(-1);
  const [replaySpeed, setReplaySpeed] = useState(1);
  const [selectedStepId, setSelectedStepId] = useState(null);
  const [inspectedFailure, setInspectedFailure] = useState(null);
  const received = useRef(new Set());
  const canvasRef = useRef(null);
  const lastStoredFrame = useRef(null);
  const latestEventSeqRef = useRef(0);
  const activeScenarioMetaRef = useRef({
    scenarioKey: null,
    scenarioTitle: null,
    stepTitle: null,
  });
  const isWatchRunRef = useRef(isWatchRun);
  const onWatchRecordingChangeRef = useRef(onWatchRecordingChange);
  useLayoutEffect(() => {
    isWatchRunRef.current = isWatchRun;
    onWatchRecordingChangeRef.current = onWatchRecordingChange;
  }, [isWatchRun, onWatchRecordingChange]);
  const [error, setError] = useState("");
  const [stopping, setStopping] = useState(false);
  const [checkpoint, setCheckpoint] = useState(null);
  // Job log lines shown while the app is installed, started and tests prepared,
  // which can take minutes before Playwright emits its first event.
  const jobTerminal = useRef(false);
  const cursor = useRef(0);
  const runJobId = activeJobId || completedJob?.jobId;
  const assessmentId =
    initialAssessmentId ||
    (runJobId &&
    assessment?.jobId === runJobId &&
    assessment.snapshotId === snapshotId
      ? assessment.id
      : null);
  const streamKey = assessmentId || runJobId;
  const currentAssessment = assessment?.id === assessmentId ? assessment : null;
  const currentJob = runJobId && jobActor?.jobId === runJobId ? jobActor : null;
  const currentJobStatus =
    completedJob?.status ||
    (activeJobId ? currentJob?.status : currentAssessment?.status);
  const recordedFrames = useMemo(
    () => (Array.isArray(watchRecording?.frames) ? watchRecording.frames : []),
    [watchRecording],
  );
  const events = useMemo(() => {
    const matchesRun = assessmentId
      ? storedEvents[0]?.assessmentId === assessmentId
      : runJobId && storedEvents[0]?.jobId === runJobId;
    if (matchesRun && storedEvents.length) return storedEvents;
    if (!runningTests && Array.isArray(watchRecording?.events)) {
      return watchRecording.events;
    }
    return [];
  }, [assessmentId, runJobId, storedEvents, runningTests, watchRecording]);
  const preparationLogs = currentJob?.logs || [];
  const liveState = deriveLiveRunState({ events, jobStatus: currentJobStatus });
  const isAllFinished = liveState.isTerminal;
  const mayStop =
    !!activeJobId &&
    !accessRevoked &&
    access.can("tests.run") &&
    (access.role === "OWNER" ||
      (jobActor?.jobId === activeJobId && jobActor?.userId === userId));

  useEffect(() => {
    jobTerminal.current = isAllFinished;
  }, [isAllFinished]);

  useEffect(() => {
    if (
      !completedJob ||
      assessmentId ||
      (completedJob.testStatus && jobTestResult?.scenarios) ||
      !["SUCCESS", "COMPLETED"].includes(completedJob.status)
    )
      return;
    let current = true;
    getJobDetailApi(completedJob.jobId)
      .then((response) => {
        if (current) {
          const testRun = response.job?.result?.testRun;
          setJobTestResult({
            jobId: completedJob.jobId,
            status: testRun?.status || completedJob.testStatus || null,
            scenarios: Array.isArray(testRun?.scenarios)
              ? testRun.scenarios
              : null,
          });
        }
      })
      .catch((err) => {
        if (current)
          console.error("[SystemTestLiveRun] Job result fetch failed:", err);
      });
    return () => {
      current = false;
    };
  }, [assessmentId, completedJob, jobTestResult?.scenarios]);

  useEffect(() => {
    if (!activeJobId) return;
    let current = true;
    let timer;
    const poll = () =>
      getJobDetailApi(activeJobId, { summary: true, includeLogs: true })
        .then((response) => {
          if (!current) return;
          const job = response.job || response.data;
          const status = job?.status || "RUNNING";
          const logs = (job?.logs || [])
            .filter(
              (log) =>
                log.message &&
                !/heartbeat|^Progress \d+%|Execution in progress \(elapsed/i.test(
                  log.message,
                ),
            )
            .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
            .slice(-40)
            .map((log) => ({
              id: log.id || `${log.createdAt}:${log.message}`,
              level: log.level,
              time: log.createdAt,
              message: log.message.replace(/^Assessment stage: /, ""),
            }));
          setJobActor((previous) => ({
            jobId: activeJobId,
            type: job?.type || previous?.type || null,
            userId: job?.userId || null,
            status,
            logs,
            executing:
              (previous?.jobId === activeJobId && previous.executing) ||
              logs.some((log) => /\bexecuting\b/i.test(log.message)),
          }));
          if (terminalJobStatuses.includes(status)) {
            clearInterval(timer);
          }
        })
        .catch((err) => {
          console.error("[SystemTestLiveRun] Job status poll failed:", err);
        });
    poll();
    timer = setInterval(poll, 4000);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [activeJobId]);

  // Resolve an assessment by its job when admission did not return an assessment ID.
  useEffect(() => {
    if (!activeJobId || assessmentId) return;
    if (currentJob?.type && currentJob.type !== "SYSTEM_TEST_ASSESSMENT")
      return;
    let active = true;
    let timer;
    const resolveRecord = async () => {
      try {
        const record = await systemEvidenceRequest(snapshotId, "assessments");
        if (!active) return;
        if (record?.jobId === activeJobId && record?.id) {
          setAssessment(assessmentState(record));
        } else {
          timer = setTimeout(resolveRecord, 1200);
        }
      } catch (err) {
        if (active) setError(err.response?.data?.message || err.message);
      }
    };

    resolveRecord();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [snapshotId, activeJobId, assessmentId, currentJob?.type]);

  // Event stream listener & polling replay (supports both assessmentId and jobId-only Watch Mode runs)
  useEffect(() => {
    let active = true;
    cursor.current = 0;
    received.current = new Set();
    lastStoredFrame.current = null;
    activeScenarioMetaRef.current = {
      scenarioKey: null,
      scenarioTitle: null,
      stepTitle: null,
    };
    queueMicrotask(() => {
      if (!active) return;
      setEvents([]);
      setCheckpoint(null);
      setStopping(false);
      setAccessRevoked(false);
    });
    if (!streamKey)
      return () => {
        active = false;
      };

    const merge = (incoming) => {
      if (!active || !incoming?.sequence) return;
      if (
        incoming.sequence <= cursor.current ||
        received.current.has(incoming.sequence)
      )
        return;
      received.current.add(incoming.sequence);
      cursor.current = contiguousCursor(cursor.current, received.current);
      for (const sequence of received.current)
        if (sequence <= cursor.current) received.current.delete(sequence);
      const stamped = {
        ...incoming,
        receivedAtMs: incoming.receivedAtMs ?? Date.now(),
      };
      latestEventSeqRef.current = Math.max(
        latestEventSeqRef.current,
        stamped.sequence,
      );
      const p = stamped.payloadJson || {};
      if (p.title) {
        const cleanFile = normalizeLiveTestFile(
          p.testFile || p.filePath || stamped.testFile || "",
        );
        const sKey = cleanFile ? `${cleanFile} › ${p.title}` : p.title;
        if (stamped.type === "SCENARIO_STARTED") {
          activeScenarioMetaRef.current = {
            scenarioKey: sKey,
            scenarioTitle: p.title,
            stepTitle: null,
          };
        } else if (stamped.type === "STEP_STARTED") {
          activeScenarioMetaRef.current = {
            scenarioKey: sKey,
            scenarioTitle: p.title,
            stepTitle: p.stepTitle || activeScenarioMetaRef.current.stepTitle,
          };
        } else if (
          stamped.type === "STEP_ENDED" &&
          activeScenarioMetaRef.current.scenarioKey === sKey
        ) {
          activeScenarioMetaRef.current = {
            ...activeScenarioMetaRef.current,
            stepTitle: p.stepTitle || activeScenarioMetaRef.current.stepTitle,
          };
        } else if (stamped.type === "SCENARIO_ENDED") {
          activeScenarioMetaRef.current = {
            scenarioKey: sKey,
            scenarioTitle: p.title,
            stepTitle: null,
          };
        }
      }
      setEvents((previous) => {
        const next = [...previous, stamped].sort(
          (a, b) => a.sequence - b.sequence,
        );
        // Keep run and scenario milestones plus up to 1500 events so multi-scenario steps remain intact.
        const trimmed = next
          .slice(0, -1500)
          .filter(
            (event) =>
              runEvent.test(event.type) || scenarioEvent.test(event.type),
          )
          .concat(next.slice(-1500));
        if (isWatchRunRef.current && onWatchRecordingChangeRef.current) {
          onWatchRecordingChangeRef.current((prev) => ({
            runKey: assessmentId || runJobId || prev?.runKey || null,
            jobId: runJobId || prev?.jobId || null,
            assessmentId: assessmentId || prev?.assessmentId || null,
            startedAtMs: prev?.startedAtMs || null,
            frames: prev?.frames || [],
            events: trimmed,
          }));
        }
        return trimmed;
      });
    };

    let replaying = false;
    let finalReplayDone = false;
    let socketFrameCount = 0;
    let socket = null;
    const replay = async () => {
      if (!assessmentId || replaying || finalReplayDone) return;
      replaying = true;
      // One last replay after the job ends collects the closing events.
      const finishing = jobTerminal.current;
      try {
        let after = cursor.current;
        for (let page = 0; page < 10; page++) {
          const batch = await systemEvidenceRequest(
            snapshotId,
            `assessments/${assessmentId}/events?after=${after}&limit=100`,
          );
          if (!active) return;
          batch.forEach(merge);
          if (batch.length < 100) break;
          after = batch.at(-1).sequence;
        }
        // Load the saved result at completion and use its frame if the socket missed it.
        if (finishing || !socketFrameCount || !socket?.connected) {
          const framesBeforePoll = socketFrameCount;
          const record = await systemEvidenceRequest(
            snapshotId,
            `assessments/${assessmentId}`,
          ).catch((err) => {
            console.error(
              "[SystemTestLiveRun] Assessment frame refresh failed:",
              err,
            );
            return null;
          });
          if (!active) return;
          if (record) {
            setAssessment(assessmentState(record));
            if (
              framesBeforePoll === socketFrameCount &&
              (finishing || !socketFrameCount || !socket?.connected) &&
              record.liveFrame &&
              (record.liveFrame !== lastStoredFrame.current?.frame ||
                record.liveFrameUrl !== lastStoredFrame.current?.url)
            ) {
              lastStoredFrame.current = {
                frame: record.liveFrame,
                url: record.liveFrameUrl,
              };
              canvasRef.current?.push(
                record.liveFrame,
                undefined,
                record.liveFrameUrl,
              );
            }
            if (finishing) finalReplayDone = true;
          }
        }
      } catch (err) {
        if (active) setError(err.response?.data?.message || err.message);
      } finally {
        replaying = false;
      }
    };

    if (assessmentId) replay();
    const intervalTimer = assessmentId ? setInterval(replay, 1800) : null;
    socket = io(socketUrl, { auth: socketAuth });
    attachSocketAuthRecovery(socket);

    const matchesStream = (event) => {
      if (event?.snapshotId !== snapshotId) return false;
      if (assessmentId) return event.assessmentId === assessmentId;
      return (
        !event.assessmentId &&
        (!runJobId || !event.jobId || event.jobId === runJobId)
      );
    };

    socket.on("connect", () => {
      if (projectId)
        socket
          .timeout(12000)
          .emit("project:subscribe", { projectId }, (timeout, result) => {
            if (!active) return;
            if (timeout) {
              setError(
                "Live updates are unavailable. Saved execution events continue to refresh.",
              );
              return;
            }
            if (!result?.ok) {
              active = false;
              if (intervalTimer) clearInterval(intervalTimer);
              setAccessRevoked(true);
              setEvents([]);
              canvasRef.current?.clear();
              setCheckpoint(null);
              lastStoredFrame.current = null;
              setError(
                "Project access unavailable. Reopen the project to check your access.",
              );
              socket.disconnect();
              return;
            }
            setError("");
          });
      try {
        const token = getAccessToken();
        const notifyUserId =
          userId ||
          (token ? JSON.parse(atob(token.split(".")[1]))?.userId : null);
        if (notifyUserId) socket.emit("subscribe_notifications", notifyUserId);
      } catch {
        /* Replay fallback continues */
      }
      if (assessmentId) replay();
    });
    socket.on("project:access-changed", (event) => {
      if (event.projectId !== projectId || !event.revoked) return;
      active = false;
      if (intervalTimer) clearInterval(intervalTimer);
      setAccessRevoked(true);
      setEvents([]);
      canvasRef.current?.clear();
      setCheckpoint(null);
      lastStoredFrame.current = null;
      setError("Your access to this project has been removed.");
      socket.disconnect();
    });

    socket.on("system-run:event", (event) => {
      if (matchesStream(event)) {
        merge(event);
      }
    });

    socket.on("system-run:frame", (event) => {
      const matchesTarget = assessmentId
        ? event.assessmentId === assessmentId
        : runJobId && event.jobId === runJobId;
      if (
        active &&
        isWatchRunRef.current &&
        event.snapshotId === snapshotId &&
        matchesTarget &&
        event.frame
      ) {
        socketFrameCount++;
        const blob = frameToBlob(event.frame, event.mime || "image/jpeg");
        if (!blob) return;
        canvasRef.current?.push(blob, event.mime || "image/jpeg", event.url);
        const frameUrl = typeof event.url === "string" ? event.url : "";
        if (
          frameUrl &&
          frameUrl !== "about:blank" &&
          onWatchRecordingChangeRef.current
        ) {
          const nowMs = Date.now();
          const meta = activeScenarioMetaRef.current || {};
          onWatchRecordingChangeRef.current((prev) => {
            const prevFrames = prev?.frames || [];
            const last = prevFrames[prevFrames.length - 1];
            const transitionChanged = Boolean(
              !last ||
              last.url !== frameUrl ||
              (meta.scenarioKey && last.scenarioKey !== meta.scenarioKey) ||
              (meta.stepTitle && last.stepTitle !== meta.stepTitle),
            );
            if (last && !transitionChanged && nowMs - last.capturedAtMs < 105) {
              return prev;
            }
            const startedAtMs = prev?.startedAtMs || nowMs;
            const appended = [
              ...prevFrames,
              {
                index: prevFrames.length,
                blob,
                mime: event.mime || "image/jpeg",
                url: frameUrl,
                capturedAtMs: nowMs,
                relMs: Math.max(0, nowMs - startedAtMs),
                lastEventSeq: latestEventSeqRef.current,
                scenarioKey: meta.scenarioKey || null,
                scenarioTitle: meta.scenarioTitle || null,
                stepTitle: meta.stepTitle || null,
              },
            ];
            const frames =
              appended.length > 2400
                ? compactReplayFrames(appended, 2400)
                : appended;
            return {
              runKey: assessmentId || runJobId || prev?.runKey || null,
              jobId: runJobId || prev?.jobId || null,
              assessmentId: assessmentId || prev?.assessmentId || null,
              startedAtMs,
              events: prev?.events || [],
              frames,
            };
          });
        }
      }
    });

    return () => {
      active = false;
      if (intervalTimer) clearInterval(intervalTimer);
      if (projectId) socket.emit("project:unsubscribe", { projectId });
      socket.disconnect();
    };
  }, [projectId, snapshotId, assessmentId, streamKey, runJobId, userId]);

  // Resolve screenshot checkpoint & active scenario
  const currentScenario = events.findLast(
    (event) =>
      event.type === "SCENARIO_STARTED" &&
      Number(event.runIndex || 1) === liveState.activeRunIndex,
  );
  const scenarioStarted = events.some(
    (event) => event.type === "SCENARIO_STARTED",
  );
  const latestPreparationStep = preparationLogs.findLast(
    (log) => !/^\[(DockerRunner|AUT Healthcheck)\]/.test(log.message),
  );
  const executionStep = preparationLogs.findLast((log) =>
    /\bexecuting\b/i.test(log.message),
  );
  const latestArtifact = events.findLast(
    (event) => event.payloadJson?.artifactId,
  );
  const artifactId = latestArtifact?.payloadJson?.artifactId;

  useEffect(() => {
    if (!artifactId || !snapshotId) return;
    const controller = new AbortController();
    let objectUrl;

    getSystemRunArtifact(snapshotId, artifactId, { signal: controller.signal })
      .then((blob) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setCheckpoint({
          artifactId,
          url: objectUrl,
          title:
            latestArtifact.payloadJson?.title ||
            currentScenario?.payloadJson?.title,
          time: new Date().toLocaleTimeString(),
        });
      })
      .catch((err) => {
        if (!controller.signal.aborted)
          setError(err.response?.data?.message || err.message);
      });

    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [
    snapshotId,
    artifactId,
    latestArtifact?.payloadJson?.title,
    currentScenario?.payloadJson?.title,
  ]);

  const handleStopRun = async () => {
    if (!mayStop || !activeJobId || stopping || isAllFinished) return;
    setStopping(true);
    try {
      await cancelJobApi(activeJobId);
    } catch (err) {
      setError(err.response?.data?.message || err.message);
      setStopping(false);
    }
  };

  const liveScenarios = [];
  const screenByScenario = new Map();
  for (const g of specGroups || []) {
    const screenLabel = g.isScreenRow
      ? `${g.displayName || g.screenName || g.filePath}${g.targetRoute ? ` (${g.targetRoute})` : ""}`
      : g.filePath || g.displayName || "Spec";
    for (const sc of g.scenarios || []) {
      const title = sc.title || sc.testName;
      if (!title) continue;
      const specPath = sc.testFile || g.filePath || "";
      const isAi =
        ["AI", "AI_GENERATED", "AI_DRAFT"].includes(
          String(sc.origin || "").toUpperCase(),
        ) || /(?:^|\/)covai-[a-f0-9]+\.(?:spec|cy)\./i.test(specPath);
      const originLabel = isAi ? "AI" : "PROJECT_EXISTING";
      screenByScenario.set(`${specPath}::${title}`, screenLabel);
      if (!screenByScenario.has(title))
        screenByScenario.set(title, screenLabel);
      liveScenarios.push({
        key: `${specPath || g.filePath || g.id}::${title}`,
        filePath: specPath,
        screenName: screenLabel,
        originLabel,
        title,
        status: sc.status,
        group: g,
        scenario: sc,
      });
    }
  }
  const hasSelectedScope = Boolean(selectedRunScope?.titles?.length);
  const defaultSelectorKey = hasSelectedScope
    ? "__SELECTED__"
    : liveScenarios.length > 1
      ? "__ALL__"
      : liveScenarios[0]?.key || "";
  const effectiveSelectorKey =
    selectedCaseKey &&
    (selectedCaseKey === "__SELECTED__"
      ? hasSelectedScope
      : selectedCaseKey === "__ALL__"
        ? liveScenarios.length > 0
        : liveScenarios.some((item) => item.key === selectedCaseKey))
      ? selectedCaseKey
      : defaultSelectorKey;
  const activeSelectedCase =
    effectiveSelectorKey === "__SELECTED__" ||
    effectiveSelectorKey === "__ALL__"
      ? null
      : liveScenarios.find((item) => item.key === effectiveSelectorKey) ||
        liveScenarios[0] ||
        null;

  const activeRunIndex = liveState.activeRunIndex || 1;
  const completedScenariosForRun =
    runJobId && jobTestResult?.jobId === runJobId
      ? jobTestResult.scenarios
      : null;
  const run = summarizeScenarios(
    events,
    activeRunIndex,
    activeJobId && plannedScenarios?.length ? plannedScenarios : null,
    completedScenariosForRun,
  );
  const { byScenario: stepsByScenario, allSteps } = useMemo(
    () => buildScenarioSteps(events, activeRunIndex, recordedFrames),
    [events, activeRunIndex, recordedFrames],
  );
  const scenarioSegments = useMemo(
    () => buildReplayScenarioSegments(recordedFrames, run.rows),
    [recordedFrames, run.rows],
  );
  const testStatus =
    completedJob?.testStatus ||
    (runJobId && jobTestResult?.jobId === runJobId
      ? jobTestResult.status
      : null);
  const failed =
    currentAssessment?.failed ??
    (testStatus === "FAILED" ||
      run.failed > 0 ||
      events.some(
        (event) =>
          event.type === "SCENARIO_FAILED" ||
          (["SCENARIO_ENDED", "RUN_ENDED"].includes(event.type) &&
            [
              "FAILED",
              "TIMEDOUT",
              "TIMED_OUT",
              "INTERRUPTED",
              "UNEXPECTED",
            ].includes(String(event.payloadJson?.status || "").toUpperCase())),
      ));
  const hasResult =
    currentAssessment?.failed !== undefined ||
    testStatus ||
    failed ||
    events.some(
      (event) => event.type === "RUN_ENDED" && event.payloadJson?.status,
    );
  const isCoverageOnlyRunning = Boolean(
    (runningTests || activeJobId) && !isWatchRun,
  );
  let status = "Idle";
  let statusVariant = "secondary";
  let stage = "Select a test case and click Run Watch to watch & replay here.";
  if (!accessRevoked) {
    if (isAllFinished) {
      if (["CANCELED", "CANCELLED"].includes(currentJobStatus)) {
        status = "Stopped";
        stage = "Run canceled";
      } else if (currentJobStatus === "FAILED") {
        status = "Error";
        statusVariant = "danger";
        stage = "The job failed";
      } else if (hasResult) {
        status = failed ? "Failed" : "Passed";
        statusVariant = failed ? "danger" : "success";
        stage = "Assessment complete";
      } else {
        status = null;
        stage = "Loading the run result";
      }
    } else if (isCoverageOnlyRunning) {
      status = "Coverage";
      statusVariant = "secondary";
      stage =
        "Coverage Mode (Watch OFF) running in background — browser screen streaming is disabled.";
    } else if (runningTests || activeJobId) {
      if (
        activeJobId &&
        (scenarioStarted || currentJob?.executing || jobExecuting)
      ) {
        status = "Running";
        statusVariant = "default";
        stage =
          run.rows.findLast((row) => row.status === "running")?.title ||
          currentScenario?.payloadJson?.title ||
          executionStep?.message ||
          "Running scenarios";
      } else {
        status = "Preparing";
        statusVariant = "warning";
        stage =
          "Preparing: " +
          (latestPreparationStep?.message || "Starting the test environment");
      }
    }
  }
  const live =
    !isCoverageOnlyRunning && (status === "Preparing" || status === "Running");
  if (stopping && live) stage = "Stopping the run";

  // Restore last recorded Watch frame when returning to Live Run tab after run finishes.
  useEffect(() => {
    if (
      live ||
      isCoverageOnlyRunning ||
      replaying ||
      replayIndex >= 0 ||
      recordedFrames.length === 0
    )
      return;
    const latest = recordedFrames[recordedFrames.length - 1];
    if (latest?.blob) {
      canvasRef.current?.push(
        latest.blob,
        latest.mime || "image/jpeg",
        latest.url,
      );
    }
  }, [live, isCoverageOnlyRunning, replaying, replayIndex, recordedFrames]);

  // Reset replay/inspection state when a new live Watch run starts.
  const liveRunId = live ? runJobId || true : null;
  const [previousLiveRun, setPreviousLiveRun] = useState(liveRunId);
  if (previousLiveRun !== liveRunId) {
    setPreviousLiveRun(liveRunId);
    if (live) {
      setReplaying(false);
      setReplayIndex(-1);
      setSelectedStepId(null);
      setInspectedFailure(null);
    }
  }

  // Replay animation loop: steps through recordedFrames from when UI appeared until end.
  useEffect(() => {
    if (!replaying || live || recordedFrames.length === 0) return undefined;
    const safeIdx = Math.max(
      0,
      Math.min(replayIndex < 0 ? 0 : replayIndex, recordedFrames.length - 1),
    );
    const currentFrame = recordedFrames[safeIdx];
    if (currentFrame?.blob) {
      canvasRef.current?.push(
        currentFrame.blob,
        currentFrame.mime || "image/jpeg",
        currentFrame.url,
      );
    }
    if (safeIdx >= recordedFrames.length - 1) {
      const doneTimer = setTimeout(() => setReplaying(false), 180);
      return () => clearTimeout(doneTimer);
    }
    const nextFrame = recordedFrames[safeIdx + 1];
    const rawDelta = Math.min(
      500,
      Math.max(55, (nextFrame.relMs || 0) - (currentFrame.relMs || 0)),
    );
    const delta = Math.max(25, Math.round(rawDelta / (replaySpeed || 1)));
    const timer = setTimeout(() => {
      setReplayIndex(safeIdx + 1);
    }, delta);
    return () => clearTimeout(timer);
  }, [replaying, live, replayIndex, replaySpeed, recordedFrames]);

  const handleToggleReplay = () => {
    if (live || recordedFrames.length === 0) return;
    if (replaying) {
      setReplaying(false);
      return;
    }
    setSelectedStepId(null);
    setInspectedFailure(null);
    setReplayIndex((prev) =>
      prev >= 0 && prev < recordedFrames.length - 1 ? prev : 0,
    );
    setReplaying(true);
  };

  const handleStepBack = () => {
    if (live || recordedFrames.length === 0) return;
    setReplaying(false);
    setSelectedStepId(null);
    setInspectedFailure(null);
    const current = replayIndex >= 0 ? replayIndex : recordedFrames.length - 1;
    const stepSize = Math.max(1, Math.round(recordedFrames.length * 0.1));
    const target = Math.max(0, current - stepSize);
    setReplayIndex(target);
    const frame = recordedFrames[target];
    if (frame?.blob) {
      canvasRef.current?.push(
        frame.blob,
        frame.mime || "image/jpeg",
        frame.url,
      );
    }
  };

  const handleStepForward = () => {
    if (live || recordedFrames.length === 0) return;
    setReplaying(false);
    setSelectedStepId(null);
    setInspectedFailure(null);
    const current = replayIndex >= 0 ? replayIndex : 0;
    const stepSize = Math.max(1, Math.round(recordedFrames.length * 0.1));
    const target = Math.min(recordedFrames.length - 1, current + stepSize);
    setReplayIndex(target);
    const frame = recordedFrames[target];
    if (frame?.blob) {
      canvasRef.current?.push(
        frame.blob,
        frame.mime || "image/jpeg",
        frame.url,
      );
    }
  };

  const handleScrubFrame = (idx) => {
    if (live || recordedFrames.length === 0) return;
    const clamped = Math.max(0, Math.min(idx, recordedFrames.length - 1));
    setReplaying(false);
    setSelectedStepId(null);
    setInspectedFailure(null);
    setReplayIndex(clamped);
    const frame = recordedFrames[clamped];
    if (frame?.blob) {
      canvasRef.current?.push(
        frame.blob,
        frame.mime || "image/jpeg",
        frame.url,
      );
    }
  };

  const handleSelectStep = (step) => {
    if (!step || live) return;
    setReplaying(false);
    setSelectedStepId(step.id);
    if (step.status === "failed" || step.errorMessage) {
      setInspectedFailure({
        key: step.scenarioKey,
        title: step.scenarioTitle,
        errorMessage: step.errorMessage || "Step failed.",
      });
    } else {
      setInspectedFailure(null);
    }
    if (recordedFrames.length > 0) {
      const idx =
        step.frameIndex >= 0
          ? Math.min(step.frameIndex, recordedFrames.length - 1)
          : recordedFrames.length - 1;
      setReplayIndex(idx);
      const frame = recordedFrames[idx];
      if (frame?.blob) {
        canvasRef.current?.push(
          frame.blob,
          frame.mime || "image/jpeg",
          frame.url,
        );
      }
    }
  };

  const handleSelectScenario = (row, scenarioSteps = []) => {
    if (!row || live) return;
    setReplaying(false);
    const failedStep = scenarioSteps.find(
      (s) => s.status === "failed" || s.errorMessage,
    );
    if (row.status === "failed" || row.errorMessage || failedStep) {
      setInspectedFailure({
        key: row.key,
        title: row.title,
        errorMessage:
          row.errorMessage ||
          failedStep?.errorMessage ||
          "Scenario failed without a step error message.",
      });
    } else {
      setInspectedFailure(null);
    }
    if (recordedFrames.length > 0) {
      const targetStep = failedStep || scenarioSteps[0];
      const seg = scenarioSegments.find(
        (s) => s.scenarioKey === row.key || s.scenarioTitle === row.title,
      );
      const idx =
        targetStep && targetStep.frameIndex >= 0
          ? Math.min(targetStep.frameIndex, recordedFrames.length - 1)
          : seg
            ? row.status === "failed"
              ? seg.endFrameIndex
              : seg.startFrameIndex
            : -1;
      if (idx >= 0) {
        setSelectedStepId(targetStep?.id || null);
        setReplayIndex(idx);
        const frame = recordedFrames[idx];
        if (frame?.blob) {
          canvasRef.current?.push(
            frame.blob,
            frame.mime || "image/jpeg",
            frame.url,
          );
        }
      }
    }
  };

  const handleShowLatest = () => {
    if (recordedFrames.length === 0) return;
    const idx = recordedFrames.length - 1;
    setReplaying(false);
    setSelectedStepId(null);
    setInspectedFailure(null);
    setReplayIndex(idx);
    const frame = recordedFrames[idx];
    if (frame?.blob) {
      canvasRef.current?.push(
        frame.blob,
        frame.mime || "image/jpeg",
        frame.url,
      );
    }
  };

  const inspectedStep = selectedStepId
    ? allSteps.find((s) => s.id === selectedStepId) || null
    : replaying && replayIndex >= 0
      ? findActiveStepForFrame(allSteps, replayIndex)
      : null;
  const activeStepId = inspectedStep?.id || null;
  const activeStepScenarioKey =
    inspectedStep?.scenarioKey || inspectedStep?.scenarioTitle || null;

  return (
    <section
      className="min-w-0 space-y-2"
      aria-label="Live Playwright execution"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex min-w-0 max-w-full flex-1 basis-52 items-center gap-2">
          {status && (
            <Badge variant={statusVariant} role="status">
              {status}
            </Badge>
          )}
          <Hint text={stage}>
            <span
              tabIndex={0}
              className="min-w-0 truncate text-xs text-[var(--color-text-secondary)]"
            >
              {stage}
            </span>
          </Hint>
        </div>

        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          {onRunScenario &&
            liveScenarios.length > 0 &&
            access.can("tests.run") && (
              <>
                <select
                  aria-label="Test case"
                  value={effectiveSelectorKey}
                  onChange={(event) => setSelectedCaseKey(event.target.value)}
                  disabled={runningTests}
                  className="h-8 min-w-0 max-w-full truncate rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-2 text-xs text-[var(--color-text)] outline-none focus-visible:border-[var(--color-primary)] disabled:opacity-50 sm:max-w-[260px]"
                >
                  {hasSelectedScope && (
                    <option value="__SELECTED__">
                      Selected tests ({selectedRunScope.titles.length})
                    </option>
                  )}
                  {liveScenarios.length > 1 && (
                    <option value="__ALL__">
                      All tests ({liveScenarios.length})
                    </option>
                  )}
                  {liveScenarios.map((item) => (
                    <option key={item.key} value={item.key}>
                      [{item.originLabel}] {item.screenName || item.filePath} ›{" "}
                      {item.title}
                    </option>
                  ))}
                </select>
                {!live &&
                  !isCoverageOnlyRunning &&
                  recordedFrames.length > 0 && (
                    <button
                      type="button"
                      onClick={handleToggleReplay}
                      title={
                        replaying
                          ? "Pause replay"
                          : "Replay recorded Watch run from start to finish"
                      }
                      className={TEST_UI.btnSecondary}
                    >
                      {replaying ? (
                        <Pause size={12} />
                      ) : (
                        <RotateCcw size={12} />
                      )}
                      <span>{replaying ? "Pause" : "Replay"}</span>
                    </button>
                  )}
                <button
                  type="button"
                  disabled={
                    runningTests ||
                    (!effectiveSelectorKey && !activeSelectedCase)
                  }
                  onClick={() => {
                    if (
                      effectiveSelectorKey === "__SELECTED__" &&
                      onRunSelectedSuite
                    ) {
                      onRunSelectedSuite(true);
                    } else if (
                      effectiveSelectorKey === "__ALL__" &&
                      onRunAllSuite
                    ) {
                      onRunAllSuite(true);
                    } else if (activeSelectedCase) {
                      onRunScenario(
                        activeSelectedCase.scenario,
                        activeSelectedCase.group,
                        true,
                      );
                    }
                  }}
                  title="Run selected scenario(s) in Watch Mode with live streaming & step replay"
                  className={TEST_UI.btnWhite}
                >
                  <Play size={11} fill="currentColor" aria-hidden="true" />
                  <span>Run Watch</span>
                </button>
              </>
            )}
          <Button
            size="sm"
            variant="outline"
            disabled={!mayStop || stopping || isAllFinished}
            onClick={handleStopRun}
            className="border-[var(--color-danger)]/40 text-[var(--color-danger)] hover:bg-[var(--color-danger)]/10"
          >
            {stopping ? (
              <Loader2 className="animate-spin" aria-hidden="true" />
            ) : (
              <Square aria-hidden="true" />
            )}
            {stopping ? "Stopping…" : "Stop"}
          </Button>
        </div>
      </div>

      {run.total > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <div
            role="progressbar"
            aria-label="Scenario progress"
            aria-valuenow={run.passed + run.failed}
            aria-valuemin={0}
            aria-valuemax={run.total}
            className="flex h-1.5 min-w-24 flex-1 overflow-hidden rounded-full bg-[var(--color-surface-secondary)]"
          >
            <div
              className="bg-emerald-500"
              style={{ width: (100 * run.passed) / run.total + "%" }}
            />
            <div
              className="bg-[var(--color-danger)]"
              style={{ width: (100 * run.failed) / run.total + "%" }}
            />
          </div>
          <span className="text-xs tabular-nums text-[var(--color-text-secondary)]">
            {run.passed} passed · {run.failed} failed · {run.total} total
          </span>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-md border border-[var(--color-danger)]/30 bg-[var(--color-danger)]/10 px-3 py-2 text-xs text-[var(--color-danger)]"
        >
          <AlertCircle size={14} className="shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      <div className="grid gap-3 lg:grid-cols-12">
        <BrowserViewer
          key={assessmentId || runJobId || snapshotId}
          canvasRef={canvasRef}
          checkpoint={
            !isCoverageOnlyRunning && checkpoint?.artifactId === artifactId
              ? checkpoint
              : null
          }
          live={live}
          ended={
            !live &&
            !isCoverageOnlyRunning &&
            (isAllFinished || recordedFrames.length > 0) &&
            !accessRevoked
          }
          coverageOnlyRunning={isCoverageOnlyRunning}
          recordedFrames={recordedFrames}
          scenarioSegments={scenarioSegments}
          replaying={replaying}
          replayIndex={replayIndex}
          replaySpeed={replaySpeed}
          inspectedStep={inspectedStep}
          inspectedFailure={inspectedFailure}
          onToggleReplay={handleToggleReplay}
          onStepBack={handleStepBack}
          onStepForward={handleStepForward}
          onChangeReplaySpeed={setReplaySpeed}
          onScrubFrame={handleScrubFrame}
          onShowLatest={handleShowLatest}
        />
        <RunScenarios
          scenarios={run.rows}
          events={events}
          preparationLogs={preparationLogs}
          finished={isAllFinished}
          screenByScenario={screenByScenario}
          stepsByScenario={stepsByScenario}
          hasRecordedFrames={!live && recordedFrames.length > 0}
          activeStepId={activeStepId}
          activeStepScenarioKey={activeStepScenarioKey}
          selectedFailureKey={inspectedFailure?.key || null}
          onSelectStep={handleSelectStep}
          onSelectScenario={handleSelectScenario}
        />
      </div>
    </section>
  );
}

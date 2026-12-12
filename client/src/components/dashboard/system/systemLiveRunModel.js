export const deriveLiveRunState = ({ events = [], jobStatus, requiredRuns = 2 }) => {
  const ended = new Set(events.filter(event => event.type === 'RUN_ENDED').map(event => event.runIndex));
  const terminal = ['SUCCESS', 'COMPLETED', 'FAILED', 'CANCELED', 'CANCELLED'].includes(jobStatus);
  return { completedRuns: ended.size, activeRunIndex: Math.min(requiredRuns, Math.max(1, ...events.map(event => event.runIndex || 1))), isTerminal: terminal, canStop: !terminal };
};

export const contiguousCursor = (current, sequences) => {
  const received = new Set(sequences);
  while (received.has(current + 1)) current++;
  return current;
};

const INTERNAL_STEP_RE = /^(?:(?:create|close) (?:context|page)\b|launch browser\b|fixture:|_covai)/i;

const FAILED_OUTCOMES = new Set(['FAILED', 'TIMEDOUT', 'TIMED_OUT', 'INTERRUPTED', 'UNEXPECTED', 'ERROR']);

export const normalizeScenarioOutcome = (eventType = '', rawStatus = '') => {
  const typeUpper = String(eventType || '').toUpperCase();
  const statusUpper = String(rawStatus || '').toUpperCase();
  const token = typeUpper === 'SCENARIO_ENDED'
    ? statusUpper
    : typeUpper.startsWith('SCENARIO_')
      ? typeUpper.slice(9)
      : statusUpper;
  if (token === 'PASSED') return 'passed';
  if (FAILED_OUTCOMES.has(token)) return 'failed';
  if (token === 'RUNNING' || token === 'STARTED') return 'running';
  return null;
};

export const normalizeLiveTestFile = (rawFile = '') => {
  const norm = String(rawFile || '').replace(/\\/g, '/').trim();
  if (!norm) return '';
  const covaiIdx = norm.lastIndexOf('/.covai-system-test/');
  if (covaiIdx >= 0) {
    const marker = '/specs/';
    const sIdx = norm.indexOf(marker, covaiIdx);
    if (sIdx >= 0) return norm.slice(sIdx + marker.length);
  }
  return norm.replace(/^\/+/, '');
};

const eventTimeMs = (event) => {
  if (Number.isFinite(event?.receivedAtMs)) return event.receivedAtMs;
  const parsed = Date.parse(event?.createdAt || '');
  return Number.isFinite(parsed) ? parsed : null;
};

export const resolveFrameIndexForStep = (step, frames = []) => {
  if (!Array.isArray(frames) || frames.length === 0) return -1;
  const stepKey = step?.scenarioKey || '';
  const stepTitle = step?.scenarioTitle || '';

  const matchesScenario = (frame) => {
    if (!frame?.scenarioKey && !frame?.scenarioTitle) return true;
    if (stepKey && frame.scenarioKey && frame.scenarioKey === stepKey) return true;
    if (stepTitle && frame.scenarioTitle && frame.scenarioTitle === stepTitle) return true;
    return false;
  };

  const searchFrames = (list, strictScenario) => {
    const startMs = step?.startedAtMs;
    const endMs = step?.endedAtMs ?? startMs;
    if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
      const windowEnd = endMs + 160;
      let inWindow = -1;
      for (let i = 0; i < list.length; i++) {
        if (strictScenario && !matchesScenario(list[i])) continue;
        const t = list[i]?.capturedAtMs;
        if (!Number.isFinite(t)) continue;
        if (t >= startMs - 50 && t <= windowEnd) {
          inWindow = i;
        }
      }
      if (inWindow >= 0) return inWindow;

      let beforeEnd = -1;
      for (let i = 0; i < list.length; i++) {
        if (strictScenario && !matchesScenario(list[i])) continue;
        const t = list[i]?.capturedAtMs;
        if (Number.isFinite(t) && t <= windowEnd) beforeEnd = i;
      }
      if (beforeEnd >= 0) return beforeEnd;
    }

    const targetSeq = step?.endSequence ?? step?.startSequence;
    if (Number.isFinite(targetSeq)) {
      let best = -1;
      for (let i = 0; i < list.length; i++) {
        if (strictScenario && !matchesScenario(list[i])) continue;
        if (Number.isFinite(list[i]?.lastEventSeq) && list[i].lastEventSeq <= targetSeq) {
          best = i;
        }
      }
      if (best >= 0) return best;
    }

    if (strictScenario && stepKey) {
      let firstScenarioFrame = -1;
      for (let i = 0; i < list.length; i++) {
        const f = list[i];
        if ((f?.scenarioKey && f.scenarioKey === stepKey) || (stepTitle && f?.scenarioTitle === stepTitle)) {
          firstScenarioFrame = i;
          if (step?.status === 'failed') continue; // Prefer failure (last) frame for failed scenario steps
          break;
        }
      }
      if (firstScenarioFrame >= 0) return firstScenarioFrame;
    }
    return -1;
  };

  const scoped = searchFrames(frames, true);
  if (scoped >= 0) return scoped;
  const fallback = searchFrames(frames, false);
  return fallback >= 0 ? fallback : 0;
};

export const buildScenarioSteps = (events = [], runIndex = 1, frames = [], { includeInternal = false } = {}) => {
  const byScenario = new Map();
  const keysByTitle = new Map();
  const openStacks = new Map();
  const scenarioStarts = new Map();
  const allSteps = [];

  for (const event of events) {
    if (Number(event?.runIndex || 1) !== Number(runIndex)) continue;
    const isStepEvent = event?.type === 'STEP_STARTED' || event?.type === 'STEP_ENDED';
    const isScenarioMilestone = /^SCENARIO_(?:STARTED|ENDED|FAILED)$/.test(String(event?.type || ''));
    if (!isStepEvent && !isScenarioMilestone) continue;

    const payload = event.payloadJson || {};
    const scenarioTitle = String(payload.title || '').trim();
    if (!scenarioTitle) continue;

    const file = normalizeLiveTestFile(payload.testFile || payload.filePath || event.testFile || '');
    const scenarioKey = file ? `${file} › ${scenarioTitle}` : (keysByTitle.get(scenarioTitle) || scenarioTitle);
    if (file && keysByTitle.get(scenarioTitle) === scenarioTitle && byScenario.has(scenarioTitle)) {
      byScenario.set(scenarioKey, byScenario.get(scenarioTitle));
      byScenario.delete(scenarioTitle);
    }
    keysByTitle.set(scenarioTitle, scenarioKey);

    if (!byScenario.has(scenarioKey)) byScenario.set(scenarioKey, []);
    if (!openStacks.has(scenarioKey)) openStacks.set(scenarioKey, []);
    const list = byScenario.get(scenarioKey);
    const stack = openStacks.get(scenarioKey);
    const ts = eventTimeMs(event);

    if (event.type === 'SCENARIO_STARTED') {
      scenarioStarts.set(scenarioKey, { ts, seq: event.sequence });
      continue;
    }

    if (event.type === 'SCENARIO_ENDED' || event.type === 'SCENARIO_FAILED') {
      const normalizedOutcome = normalizeScenarioOutcome(event.type, payload.status);
      const errMsg = payload.errorMessage ? String(payload.errorMessage) : null;
      const isFailure = normalizedOutcome === 'failed' || Boolean(errMsg);

      while (stack.length > 0) {
        const openStep = stack.pop();
        openStep.status = isFailure ? 'failed' : 'passed';
        openStep.endSequence = event.sequence;
        openStep.endedAtMs = ts;
        if (isFailure && errMsg && stack.length === 0 && !openStep.errorMessage) {
          openStep.errorMessage = errMsg;
        }
        if (Number.isFinite(openStep.startedAtMs) && Number.isFinite(ts)) {
          openStep.durationMs = Math.max(0, ts - openStep.startedAtMs);
        }
      }

      if (isFailure && list.length === 0) {
        const started = scenarioStarts.get(scenarioKey);
        const failLabel =
          String(payload.status || '').toUpperCase() === 'TIMEDOUT'
            ? 'Scenario timed out before completing steps'
            : 'Scenario failed';
        const syntheticStep = {
          id: `step-${event.sequence}`,
          scenarioKey,
          scenarioTitle,
          stepTitle: failLabel,
          stepCategory: 'error',
          depth: 0,
          status: 'failed',
          durationMs: Number.isFinite(payload.durationMs) ? payload.durationMs : null,
          errorMessage: errMsg || failLabel,
          startSequence: started?.seq ?? event.sequence,
          endSequence: event.sequence,
          startedAtMs: started?.ts ?? ts,
          endedAtMs: ts,
          frameIndex: -1,
        };
        list.push(syntheticStep);
        allSteps.push(syntheticStep);
      }
      continue;
    }

    const stepTitle = String(payload.stepTitle || '').trim();
    if (!stepTitle) continue;
    if (!includeInternal && INTERNAL_STEP_RE.test(stepTitle)) continue;

    if (event.type === 'STEP_STARTED') {
      const step = {
        id: `step-${event.sequence}`,
        scenarioKey,
        scenarioTitle,
        stepTitle,
        stepCategory: payload.stepCategory || 'pw:api',
        depth: stack.length,
        status: 'running',
        durationMs: null,
        errorMessage: null,
        startSequence: event.sequence,
        endSequence: null,
        startedAtMs: ts,
        endedAtMs: null,
        frameIndex: -1,
      };
      list.push(step);
      stack.push(step);
      allSteps.push(step);
    } else {
      let idx = -1;
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].stepTitle === stepTitle) {
          idx = i;
          break;
        }
      }
      if (idx >= 0) {
        const [step] = stack.splice(idx, 1);
        const outcome = String(payload.status || '').toUpperCase();
        step.status = outcome === 'FAILED' || payload.errorMessage ? 'failed' : 'passed';
        step.errorMessage = payload.errorMessage || null;
        step.endSequence = event.sequence;
        step.endedAtMs = ts;
        if (Number.isFinite(payload.durationMs)) {
          step.durationMs = payload.durationMs;
        } else if (Number.isFinite(step.startedAtMs) && Number.isFinite(ts)) {
          step.durationMs = Math.max(0, ts - step.startedAtMs);
        }
      } else {
        const step = {
          id: `step-${event.sequence}`,
          scenarioKey,
          scenarioTitle,
          stepTitle,
          stepCategory: payload.stepCategory || 'pw:api',
          depth: stack.length,
          status: String(payload.status || '').toUpperCase() === 'FAILED' || payload.errorMessage ? 'failed' : 'passed',
          durationMs: Number.isFinite(payload.durationMs) ? payload.durationMs : null,
          errorMessage: payload.errorMessage || null,
          startSequence: event.sequence,
          endSequence: event.sequence,
          startedAtMs: ts,
          endedAtMs: ts,
          frameIndex: -1,
        };
        list.push(step);
        allSteps.push(step);
      }
    }
  }

  for (const step of allSteps) {
    step.frameIndex = resolveFrameIndexForStep(step, frames);
  }

  return { byScenario, allSteps };
};

export const compactReplayFrames = (frames = [], maxFrames = 2400) => {
  if (!Array.isArray(frames) || frames.length <= maxFrames) return frames;
  const keepIndices = new Set([0, frames.length - 1]);
  for (let i = 1; i < frames.length; i++) {
    const prev = frames[i - 1];
    const curr = frames[i];
    if (
      curr?.scenarioKey !== prev?.scenarioKey ||
      curr?.stepTitle !== prev?.stepTitle ||
      curr?.url !== prev?.url
    ) {
      keepIndices.add(i);
    }
  }
  const remainingSlots = Math.max(2, maxFrames - keepIndices.size);
  const stride = Math.max(2, Math.ceil(frames.length / remainingSlots));
  for (let i = 0; i < frames.length; i += stride) {
    keepIndices.add(i);
  }
  return frames
    .filter((_, idx) => keepIndices.has(idx))
    .map((frame, index) => ({ ...frame, index }));
};

export const buildReplayScenarioSegments = (frames = [], scenarios = []) => {
  if (!Array.isArray(frames) || frames.length === 0) return [];
  const totalFrames = frames.length;
  const statusByKey = new Map();
  const statusByTitle = new Map();
  for (const row of scenarios || []) {
    if (row?.key) statusByKey.set(row.key, row.status || 'pending');
    if (row?.title) statusByTitle.set(row.title, row.status || 'pending');
  }

  const segments = [];
  let current = null;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const rawKey = f?.scenarioKey || f?.scenarioTitle || 'default';
    const rawTitle = f?.scenarioTitle || f?.stepTitle || 'Scenario';
    if (!current || current.scenarioKey !== rawKey) {
      if (current) {
        current.endFrameIndex = i - 1;
        segments.push(current);
      }
      current = {
        scenarioIndex: segments.length + 1,
        scenarioKey: rawKey,
        scenarioTitle: rawTitle,
        status: statusByKey.get(rawKey) || statusByTitle.get(rawTitle) || 'pending',
        startFrameIndex: i,
        endFrameIndex: i,
      };
    } else {
      current.endFrameIndex = i;
      if (!current.scenarioTitle && rawTitle) current.scenarioTitle = rawTitle;
    }
  }
  if (current) segments.push(current);

  const totalScenarios = segments.length;
  return segments.map((seg) => {
    const count = seg.endFrameIndex - seg.startFrameIndex + 1;
    return {
      ...seg,
      totalScenarios,
      startPct: (seg.startFrameIndex / totalFrames) * 100,
      widthPct: (count / totalFrames) * 100,
    };
  });
};

export const findActiveStepForFrame = (steps = [], frameIndex = -1) => {
  if (!Array.isArray(steps) || steps.length === 0 || frameIndex < 0) return null;
  let active = null;
  for (const step of steps) {
    if (step.frameIndex >= 0 && step.frameIndex <= frameIndex) {
      active = step;
    }
  }
  return active || steps[0];
};

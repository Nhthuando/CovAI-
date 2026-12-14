import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveLiveRunState,
  contiguousCursor,
  buildScenarioSteps,
  findActiveStepForFrame,
  normalizeScenarioOutcome,
  buildReplayScenarioSegments,
  compactReplayFrames,
} from './systemLiveRunModel.js';
test('run one ending does not finish a two-run assessment', () => {
  assert.equal(deriveLiveRunState({ events: [{ type: 'RUN_ENDED', runIndex: 1 }], jobStatus: 'RUNNING' }).isTerminal, false);
  assert.equal(deriveLiveRunState({ jobStatus: 'COMPLETED' }).canStop, false);
});
test('out of order socket events do not skip replay gaps', () => {
  assert.equal(contiguousCursor(6, [9]), 6);
  assert.equal(contiguousCursor(6, [9, 8, 7, 7]), 9);
});
test('buildScenarioSteps pairs STEP_STARTED and STEP_ENDED and resolves recorded frame indices', () => {
  const frames = [
    { index: 0, capturedAtMs: 1100, relMs: 0, lastEventSeq: 2 },
    { index: 1, capturedAtMs: 1500, relMs: 400, lastEventSeq: 3 },
    { index: 2, capturedAtMs: 2200, relMs: 1100, lastEventSeq: 5 },
  ];
  const events = [
    { sequence: 1, runIndex: 1, type: 'SCENARIO_STARTED', payloadJson: { title: 'Search flow', testFile: 'e2e/home.spec.mjs' } },
    { sequence: 2, runIndex: 1, type: 'STEP_STARTED', receivedAtMs: 1000, payloadJson: { title: 'Search flow', testFile: 'e2e/home.spec.mjs', stepTitle: 'Open home page', stepCategory: 'test.step' } },
    { sequence: 3, runIndex: 1, type: 'STEP_ENDED', receivedAtMs: 1450, payloadJson: { title: 'Search flow', testFile: 'e2e/home.spec.mjs', stepTitle: 'Open home page', stepCategory: 'test.step', status: 'PASSED' } },
    { sequence: 4, runIndex: 1, type: 'STEP_STARTED', receivedAtMs: 1600, payloadJson: { title: 'Search flow', testFile: 'e2e/home.spec.mjs', stepTitle: 'Fill search box', stepCategory: 'pw:api' } },
    { sequence: 5, runIndex: 1, type: 'STEP_ENDED', receivedAtMs: 2150, payloadJson: { title: 'Search flow', testFile: 'e2e/home.spec.mjs', stepTitle: 'Fill search box', stepCategory: 'pw:api', status: 'PASSED' } },
  ];
  const { byScenario, allSteps } = buildScenarioSteps(events, 1, frames);
  assert.equal(allSteps.length, 2);
  assert.equal(allSteps[0].frameIndex, 1);
  assert.equal(allSteps[1].frameIndex, 2);
  assert.equal(byScenario.get('e2e/home.spec.mjs › Search flow').length, 2);
  assert.equal(findActiveStepForFrame(allSteps, 1)?.stepTitle, 'Open home page');
  assert.equal(findActiveStepForFrame(allSteps, 2)?.stepTitle, 'Fill search box');
});
test('timedOut scenarios become failed, emit synthetic failure step, and group multi-scenario replay segments', () => {
  assert.equal(normalizeScenarioOutcome('SCENARIO_ENDED', 'timedOut'), 'failed');
  assert.equal(normalizeScenarioOutcome('SCENARIO_ENDED', 'interrupted'), 'failed');
  const frames = [
    { index: 0, scenarioKey: 'a.spec.mjs › First', scenarioTitle: 'First', capturedAtMs: 1000, relMs: 0, url: 'http://127.0.0.1:3000/' },
    { index: 1, scenarioKey: 'a.spec.mjs › First', scenarioTitle: 'First', capturedAtMs: 1400, relMs: 400, url: 'http://127.0.0.1:3000/' },
    { index: 2, scenarioKey: 'b.spec.mjs › Second', scenarioTitle: 'Second', capturedAtMs: 1800, relMs: 800, url: 'http://127.0.0.1:3000/' },
  ];
  const events = [
    { sequence: 1, runIndex: 1, type: 'SCENARIO_STARTED', receivedAtMs: 900, payloadJson: { title: 'First', testFile: 'a.spec.mjs' } },
    { sequence: 2, runIndex: 1, type: 'SCENARIO_ENDED', receivedAtMs: 1500, payloadJson: { title: 'First', testFile: 'a.spec.mjs', status: 'timedOut', durationMs: 600, errorMessage: 'Timeout 5000ms exceeded' } },
    { sequence: 3, runIndex: 1, type: 'SCENARIO_STARTED', receivedAtMs: 1700, payloadJson: { title: 'Second', testFile: 'b.spec.mjs' } },
    { sequence: 4, runIndex: 1, type: 'STEP_STARTED', receivedAtMs: 1750, payloadJson: { title: 'Second', testFile: 'b.spec.mjs', stepTitle: 'Navigate' } },
    { sequence: 5, runIndex: 1, type: 'STEP_ENDED', receivedAtMs: 1850, payloadJson: { title: 'Second', testFile: 'b.spec.mjs', stepTitle: 'Navigate', status: 'PASSED' } },
    { sequence: 6, runIndex: 1, type: 'SCENARIO_ENDED', receivedAtMs: 1900, payloadJson: { title: 'Second', testFile: 'b.spec.mjs', status: 'passed', durationMs: 200 } },
  ];
  const { byScenario } = buildScenarioSteps(events, 1, frames);
  const firstSteps = byScenario.get('a.spec.mjs › First');
  assert.equal(firstSteps.length, 1);
  assert.equal(firstSteps[0].status, 'failed');
  assert.match(firstSteps[0].errorMessage, /Timeout 5000ms/);
  assert.equal(firstSteps[0].frameIndex, 1);

  const segments = buildReplayScenarioSegments(frames, [
    { key: 'a.spec.mjs › First', title: 'First', status: 'failed' },
    { key: 'b.spec.mjs › Second', title: 'Second', status: 'passed' },
  ]);
  assert.equal(segments.length, 2);
  assert.equal(segments[0].scenarioIndex, 1);
  assert.equal(segments[0].status, 'failed');
  assert.equal(segments[1].scenarioIndex, 2);
  assert.equal(segments[1].status, 'passed');

  const compacted = compactReplayFrames(frames, 2);
  assert.equal(compacted.some((f) => f.scenarioKey === 'b.spec.mjs › Second'), true);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectionForRun, connectionLabel, connectionState, latestConnections, latestQuestionSets } from './runSelection.js';
import { getStepStatus } from './evaluationSteps.js';

const version = (id, number, extra = {}) => ({
  id, version: number, createdAt: `2026-01-0${number}T00:00:00Z`, config: { executionMode: 'MANAGED_PROJECT', endpointPath: '/api/chat' }, ...extra,
});
const bot = (id, versions, extra = {}) => ({ id, name: 'Bot', versions, ...extra });

test('each chatbot offers only its newest connection, and archived ones are left out', () => {
  const items = latestConnections([
    bot('a', [version('a1', 1), version('a2', 2)]),
    bot('b', [version('b3', 3)]),
    bot('c', [version('c1', 1)], { archivedAt: '2026-01-05' }),
    bot('d', []),
  ]);
  assert.deepEqual(items.map(item => item.version.id), ['b3', 'a2']);
});

test('question sets use the newest approved version, never a draft', () => {
  const items = latestQuestionSets([
    { id: 'p', name: 'Policy', versions: [
      { id: 'p3', version: 3, status: 'DRAFT' },
      { id: 'p2', version: 2, status: 'APPROVED', approvedAt: '2026-01-02' },
      { id: 'p1', version: 1, status: 'APPROVED', approvedAt: '2026-01-01' },
    ] },
    { id: 'q', name: 'Draft only', versions: [{ id: 'q1', version: 1, status: 'DRAFT' }] },
  ]);
  assert.deepEqual(items.map(item => item.version.id), ['p2']);
});

test('running again finds the newest connection of the chatbot that was used', () => {
  const targets = [bot('a', [version('a1', 1), version('a2', 2)])];
  assert.equal(connectionForRun(targets, 'a1').version.id, 'a2');
  assert.equal(connectionForRun(targets, 'missing'), null);
});

test('chatbots with the same name are told apart by route, then by number', () => {
  const items = latestConnections([
    bot('a', [version('a1', 1)]),
    bot('b', [version('b1', 1)]),
    bot('c', [version('c1', 1, { config: { executionMode: 'EXTERNAL_URL', endpoint: 'https://bot.example.com/chat' } })]),
  ]);
  assert.deepEqual(items.map(item => connectionLabel(item, items)), ['Bot · /api/chat · #1', 'Bot · /api/chat · #2', 'Bot · bot.example.com']);
  assert.equal(connectionLabel(items[0], [items[0]]), 'Bot');
});

test('the connect step is done only after the connection was tested', () => {
  assert.equal(connectionState(version('x', 1, { connectionTest: { status: 'FAILED' } })), 'FAILED');
  const saved = getStepStatus({ targets: [bot('a', [version('a1', 1)])] }).connect;
  assert.equal(saved.done, false);
  assert.match(saved.summary, /Not tested yet/);
  assert.equal(getStepStatus({ targets: [bot('a', [version('a1', 1, { connectionVerified: true })])] }).connect.done, true);
});

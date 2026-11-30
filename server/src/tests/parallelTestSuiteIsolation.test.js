import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, describe, expect, it } from '@jest/globals';
import {
  resolveOperationTestDomain,
  areSameTypeOperationsIncompatible,
  isTestArtifactOnlyPath,
  canAdvanceAcrossBenignTestRevisions,
} from '../utils/projectOperationConcurrency.js';
import {
  resolveAvailableAutPort,
  releaseAutPort,
} from '../services/autLifecycle.service.js';
import {
  detachNodeModulesLinksForWrite,
  publishInstalledNodeModulesAtomically,
} from '../services/dependencyResolution.service.js';

const tempDirs = [];
const makeTempDir = (prefix = 'covai-parallel-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup races on Windows
    }
  }
});

describe('Parallel Test Suite Execution & Isolation Guards', () => {
  describe('Domain classification & AI_TESTS concurrent admission', () => {
    it('classifies Unit, Integration, and System operations into distinct domains', () => {
      expect(resolveOperationTestDomain('RUN_TESTS', {})).toBe('UNIT');
      expect(resolveOperationTestDomain('SUPERTEST_COVERAGE', {})).toBe('INTEGRATION');
      expect(resolveOperationTestDomain('SYSTEM_TEST_ANALYSIS', {})).toBe('SYSTEM');
      expect(resolveOperationTestDomain('AI_TESTS', { mode: 'SKELETON' })).toBe('UNIT');
      expect(resolveOperationTestDomain('AI_TESTS', { mode: 'INTEGRATION_GENERATION' })).toBe('INTEGRATION');
      expect(resolveOperationTestDomain('AI_TESTS', { mode: 'PLAYWRIGHT_E2E' })).toBe('SYSTEM');
    });

    it('allows concurrent AI_TESTS across different test domains while serializing same-domain duplicates', () => {
      expect(
        areSameTypeOperationsIncompatible(
          'AI_TESTS',
          { mode: 'INTEGRATION_GENERATION' },
          { mode: 'PLAYWRIGHT_E2E' },
        ),
      ).toBe(false);
      expect(
        areSameTypeOperationsIncompatible(
          'AI_TESTS',
          { mode: 'SKELETON' },
          { mode: 'INTEGRATION_GENERATION' },
        ),
      ).toBe(false);
      expect(
        areSameTypeOperationsIncompatible(
          'AI_TESTS',
          { mode: 'INTEGRATION_GENERATION' },
          { mode: 'INTEGRATION_GENERATION', targetEndpoints: ['/users'] },
        ),
      ).toBe(true);
      expect(
        areSameTypeOperationsIncompatible('RUN_TESTS', { mode: 'FULL' }, { mode: 'CHANGED' }),
      ).toBe(true);
    });
  });

  describe('Test artifact path boundary & benign revision reconciliation', () => {
    it('strictly accepts test files/directories and rejects source files, manifests, and .env/.git', () => {
      expect(isTestArtifactOnlyPath('tests/system/ai-generated.spec.js')).toBe(true);
      expect(isTestArtifactOnlyPath('__ai_tests__/users.integration.test.js')).toBe(true);
      expect(isTestArtifactOnlyPath('src/math.unit.test.ts')).toBe(true);
      expect(isTestArtifactOnlyPath('cypress/e2e/login.cy.js')).toBe(true);

      expect(isTestArtifactOnlyPath('a.js')).toBe(false);
      expect(isTestArtifactOnlyPath('src/services/user.service.js')).toBe(false);
      expect(isTestArtifactOnlyPath('package.json')).toBe(false);
      expect(isTestArtifactOnlyPath('package-lock.json')).toBe(false);
      expect(isTestArtifactOnlyPath('.env')).toBe(false);
      expect(isTestArtifactOnlyPath('.git/HEAD')).toBe(false);
    });

    it('permits Unit/Integration/System runners and disjoint AI publishers to advance across contiguous AI test revisions', async () => {
      const mockDb = {
        projectOperation: {
          findMany: async () => [
            {
              id: 'op-int-ai',
              type: 'AI_TESTS',
              inputJson: { mode: 'INTEGRATION_GENERATION' },
              capturedWorkspaceRevision: 10,
              resultJson: {
                baseWorkspaceRevision: 10,
                workspaceRevision: 11,
                changedPaths: ['__ai_tests__/orders.integration.test.js'],
              },
            },
            {
              id: 'op-sys-ai',
              type: 'AI_TESTS',
              inputJson: { mode: 'PLAYWRIGHT_E2E' },
              capturedWorkspaceRevision: 10,
              resultJson: {
                baseWorkspaceRevision: 11,
                workspaceRevision: 12,
                changedPaths: ['tests/system/ai-generated.spec.js'],
              },
            },
          ],
        },
      };

      // Unit test runner started at rev 10, finishes at rev 12 -> succeeds
      expect(
        await canAdvanceAcrossBenignTestRevisions({
          db: mockDb,
          projectId: 'proj-1',
          fromRevision: 10,
          toRevision: 12,
          consumerType: 'RUN_TESTS',
          consumerInput: { mode: 'FULL' },
        }),
      ).toBe(true);

      // Unit test apply started at rev 10, writes disjoint unit test at rev 12 -> succeeds
      expect(
        await canAdvanceAcrossBenignTestRevisions({
          db: mockDb,
          projectId: 'proj-1',
          fromRevision: 10,
          toRevision: 12,
          consumerType: 'APPLY_UNIT_SUGGESTION',
          consumerInput: {},
          candidateChangedPaths: ['src/calc.test.js'],
        }),
      ).toBe(true);

      // Overlapping target path -> rejected to prevent clobbering
      expect(
        await canAdvanceAcrossBenignTestRevisions({
          db: mockDb,
          projectId: 'proj-1',
          fromRevision: 10,
          toRevision: 12,
          consumerType: 'APPLY_UNIT_SUGGESTION',
          consumerInput: {},
          candidateChangedPaths: ['tests/system/ai-generated.spec.js'],
        }),
      ).toBe(false);

      // Unaccounted revision 13 (e.g. human source edit to a.js) -> strictly rejected
      expect(
        await canAdvanceAcrossBenignTestRevisions({
          db: mockDb,
          projectId: 'proj-1',
          fromRevision: 10,
          toRevision: 13,
          consumerType: 'RUN_TESTS',
          consumerInput: { mode: 'FULL' },
        }),
      ).toBe(false);
    });
  });

  describe('Concurrent AUT port reservation', () => {
    it('assigns distinct ports to simultaneous callers before servers bind and reclaims released ports', async () => {
      const dirA = makeTempDir('aut-a-');
      const dirB = makeTempDir('aut-b-');

      const [portA, portB] = await Promise.all([
        resolveAvailableAutPort(dirA, 43100),
        resolveAvailableAutPort(dirB, 43100),
      ]);

      try {
        expect(portA).not.toBe(portB);
        expect(portA).toBeGreaterThanOrEqual(43100);
        expect(portB).toBeGreaterThanOrEqual(43100);
      } finally {
        releaseAutPort(portA);
        releaseAutPort(portB);
      }

      const reusedPort = await resolveAvailableAutPort(dirA, portA);
      releaseAutPort(reusedPort);
      expect(reusedPort).toBe(portA);
    });
  });

  describe('Workspace node_modules junction isolation & atomic publication', () => {
    it('detaches borrowed junction before write without deleting canonical node_modules contents', () => {
      const origDir = makeTempDir('orig-ws-');
      const workDir = makeTempDir('work-ws-');
      const origNm = path.join(origDir, 'node_modules', 'lodash');
      fs.mkdirSync(origNm, { recursive: true });
      fs.writeFileSync(path.join(origNm, 'index.js'), 'module.exports = 42;');

      const workNm = path.join(workDir, 'node_modules');
      fs.symlinkSync(
        path.join(origDir, 'node_modules'),
        workNm,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      expect(fs.lstatSync(workNm).isSymbolicLink()).toBe(true);

      detachNodeModulesLinksForWrite(workDir);

      expect(fs.existsSync(workNm)).toBe(false);
      // Canonical node_modules remains completely untouched
      expect(fs.existsSync(path.join(origNm, 'index.js'))).toBe(true);
    });

    it('publishes newly installed node_modules atomically without corrupting an existing target', () => {
      const origDir = makeTempDir('orig-pub-');
      const workDirA = makeTempDir('work-pub-a-');
      const workDirB = makeTempDir('work-pub-b-');

      const workNmA = path.join(workDirA, 'node_modules');
      fs.mkdirSync(path.join(workNmA, 'jest'), { recursive: true });
      fs.writeFileSync(path.join(workNmA, 'jest', 'package.json'), '{"name":"jest"}');

      const workNmB = path.join(workDirB, 'node_modules');
      fs.mkdirSync(path.join(workNmB, 'vitest'), { recursive: true });
      fs.writeFileSync(path.join(workNmB, 'vitest', 'package.json'), '{"name":"vitest"}');

      const origNm = path.join(origDir, 'node_modules');
      expect(publishInstalledNodeModulesAtomically(workNmA, origNm)).toBe(true);
      expect(fs.existsSync(path.join(origNm, 'jest', 'package.json'))).toBe(true);

      // Second concurrent publisher sees existing origNm and cleanly skips without leaving staging dirs
      expect(publishInstalledNodeModulesAtomically(workNmB, origNm)).toBe(false);
      expect(fs.existsSync(path.join(origNm, 'vitest'))).toBe(false);
      const leftovers = fs.readdirSync(origDir).filter((name) => name.includes('.covai-staging-'));
      expect(leftovers).toHaveLength(0);
    });
  });
});

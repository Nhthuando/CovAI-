import { describe, test, expect, jest, afterEach } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('scanWorkspaceJob.service', () => {
  const tempDirs = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (_) {}
    }
    jest.restoreAllMocks();
    jest.resetModules();
  });

  test('UNIT_SCAN_FUNCTIONS extracts business logic files & functions and persists via transaction', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'covai-unit-scan-'));
    tempDirs.push(tmpRoot);
    fs.mkdirSync(path.join(tmpRoot, 'src', 'services'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, 'package.json'),
      JSON.stringify({ name: 'sample-app', version: '1.0.0' }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpRoot, 'src', 'services', 'math.service.js'),
      `export function add(a, b) { return a + b; }\nexport const multiply = (a, b) => a * b;\n`,
      'utf8',
    );

    const createManyFileMock = jest.fn(async ({ data }) => ({ count: data.length }));
    const createManyFuncMock = jest.fn(async ({ data }) => ({ count: data.length }));
    const markJobRunningMock = jest.fn(async () => {});
    const markJobSuccessMock = jest.fn(async () => {});
    const markJobFailedMock = jest.fn(async () => {});
    const updateJobProgressMock = jest.fn(async () => {});
    const addJobLogMock = jest.fn(async () => {});
    const invalidateCacheMock = jest.fn();

    jest.unstable_mockModule('../config/prisma.js', () => ({
      default: {
        $transaction: async (fn) =>
          fn({
            coverageFile: { createMany: createManyFileMock },
            coverageFunction: { createMany: createManyFuncMock },
          }),
      },
    }));
    jest.unstable_mockModule('../services/job.service.js', () => ({
      getJobById: jest.fn(async () => ({
        id: 'job-unit-1',
        snapshotId: 'snap-1',
        payloadJson: JSON.stringify({ snapshotId: 'snap-1', mode: 'UNIT_SCAN_FUNCTIONS' }),
        snapshot: { id: 'snap-1', rootDir: tmpRoot },
      })),
      markJobRunning: markJobRunningMock,
      markJobSuccess: markJobSuccessMock,
      markJobFailed: markJobFailedMock,
      updateJobProgress: updateJobProgressMock,
      addJobLog: addJobLogMock,
    }));
    jest.unstable_mockModule('../services/integrationWorkspace.service.js', () => ({
      buildIntegrationWorkspace: jest.fn(),
    }));
    jest.unstable_mockModule('../controllers/coverage.controller.js', () => ({
      invalidateCoverageCache: invalidateCacheMock,
    }));

    const { processParseCoverageJob } = await import('../services/scanWorkspaceJob.service.js');
    await processParseCoverageJob('job-unit-1');

    expect(markJobRunningMock).toHaveBeenCalledWith('job-unit-1');
    expect(createManyFileMock).toHaveBeenCalledTimes(1);
    expect(createManyFileMock.mock.calls[0][0].data.map((d) => d.filePath)).toContain(
      'src/services/math.service.js',
    );
    expect(createManyFuncMock).toHaveBeenCalledTimes(1);
    const fnNames = createManyFuncMock.mock.calls[0][0].data.map((f) => f.functionName);
    expect(fnNames).toEqual(expect.arrayContaining(['add', 'multiply']));
    expect(invalidateCacheMock).toHaveBeenCalledWith('snap-1');
    expect(markJobSuccessMock).toHaveBeenCalledWith(
      'job-unit-1',
      expect.objectContaining({
        mode: 'UNIT_SCAN_FUNCTIONS',
        snapshotId: 'snap-1',
        fileCount: 1,
        functionCount: 2,
      }),
    );
    expect(markJobFailedMock).not.toHaveBeenCalled();
  });

  test('UNIT_SCAN_FUNCTIONS scans JS/TS entrypoints, public scripts, and JSX components that declare functions', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'covai-unit-scan-all-'));
    tempDirs.push(tmpRoot);
    fs.mkdirSync(path.join(tmpRoot, 'public'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'src', 'components'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, 'package.json'),
      JSON.stringify({ name: 'simple-app', version: '1.0.0' }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpRoot, 'server.js'),
      `function sendJson(res, payload) { res.end(JSON.stringify(payload)); }\nfunction getContentType(fp) { return fp.endsWith('.js') ? 'text/javascript' : 'text/plain'; }\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpRoot, 'public', 'app.js'),
      `function filterProducts(items, q) { return items.filter(Boolean); }\nconst formatPrice = (p) => String(p);\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpRoot, 'src', 'components', 'Card.jsx'),
      `export function Card({ title }) { return <div>{title}</div>; }\n`,
      'utf8',
    );
    fs.mkdirSync(path.join(tmpRoot, 'src', 'routes'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, 'src', 'routes', 'empty-route.js'),
      `export const CONSTANT_ONLY = 42;\n`,
      'utf8',
    );

    const createManyFileMock = jest.fn(async ({ data }) => ({ count: data.length }));
    const createManyFuncMock = jest.fn(async ({ data }) => ({ count: data.length }));
    const markJobSuccessMock = jest.fn(async () => {});
    const markJobFailedMock = jest.fn(async () => {});

    jest.unstable_mockModule('../config/prisma.js', () => ({
      default: {
        $transaction: async (fn) =>
          fn({
            coverageFile: { createMany: createManyFileMock },
            coverageFunction: { createMany: createManyFuncMock },
          }),
      },
    }));
    jest.unstable_mockModule('../services/job.service.js', () => ({
      getJobById: jest.fn(async () => ({
        id: 'job-unit-all',
        snapshotId: 'snap-all',
        payloadJson: JSON.stringify({ snapshotId: 'snap-all', mode: 'UNIT_SCAN_FUNCTIONS' }),
        snapshot: { id: 'snap-all', rootDir: tmpRoot },
      })),
      markJobRunning: jest.fn(async () => {}),
      markJobSuccess: markJobSuccessMock,
      markJobFailed: markJobFailedMock,
      updateJobProgress: jest.fn(async () => {}),
      addJobLog: jest.fn(async () => {}),
    }));
    jest.unstable_mockModule('../services/integrationWorkspace.service.js', () => ({
      buildIntegrationWorkspace: jest.fn(),
    }));
    jest.unstable_mockModule('../controllers/coverage.controller.js', () => ({
      invalidateCoverageCache: jest.fn(),
    }));

    const { processParseCoverageJob } = await import('../services/scanWorkspaceJob.service.js');
    await processParseCoverageJob('job-unit-all');

    const persistedFiles = createManyFileMock.mock.calls.flatMap((c) =>
      c[0].data.map((d) => d.filePath),
    );
    expect(persistedFiles).toEqual(
      expect.arrayContaining(['server.js', 'public/app.js', 'src/components/Card.jsx']),
    );
    expect(persistedFiles).not.toContain('src/routes/empty-route.js');
    const persistedFns = createManyFuncMock.mock.calls.flatMap((c) =>
      c[0].data.map((f) => f.functionName),
    );
    expect(persistedFns).toEqual(
      expect.arrayContaining(['sendJson', 'getContentType', 'filterProducts', 'formatPrice', 'Card']),
    );
    expect(markJobSuccessMock).toHaveBeenCalledWith(
      'job-unit-all',
      expect.objectContaining({
        mode: 'UNIT_SCAN_FUNCTIONS',
        fileCount: 3,
        functionCount: 5,
      }),
    );
    expect(markJobFailedMock).not.toHaveBeenCalled();
  });

  test('INTEGRATION_SCAN_APIS triggers buildIntegrationWorkspace with scanNow and records endpointCount', async () => {
    const buildIntegrationMock = jest.fn(async () => ({
      endpoints: [{ method: 'GET', path: '/api/v1/products' }],
      generation: { sourceFilesCount: 3 },
    }));
    const markJobRunningMock = jest.fn(async () => {});
    const markJobSuccessMock = jest.fn(async () => {});
    const markJobFailedMock = jest.fn(async () => {});

    jest.unstable_mockModule('../config/prisma.js', () => ({
      default: { $transaction: jest.fn() },
    }));
    jest.unstable_mockModule('../services/job.service.js', () => ({
      getJobById: jest.fn(async () => ({
        id: 'job-int-1',
        snapshotId: 'snap-2',
        payloadJson: JSON.stringify({ snapshotId: 'snap-2', mode: 'INTEGRATION_SCAN_APIS' }),
        snapshot: { id: 'snap-2', rootDir: 'uploads/snapshots/snap-2' },
      })),
      markJobRunning: markJobRunningMock,
      markJobSuccess: markJobSuccessMock,
      markJobFailed: markJobFailedMock,
      updateJobProgress: jest.fn(async () => {}),
      addJobLog: jest.fn(async () => {}),
    }));
    jest.unstable_mockModule('../services/integrationWorkspace.service.js', () => ({
      buildIntegrationWorkspace: buildIntegrationMock,
    }));
    jest.unstable_mockModule('../controllers/coverage.controller.js', () => ({
      invalidateCoverageCache: jest.fn(),
    }));

    const { processParseCoverageJob } = await import('../services/scanWorkspaceJob.service.js');
    await processParseCoverageJob('job-int-1');

    expect(buildIntegrationMock).toHaveBeenCalledWith('snap-2', {
      scanNow: true,
      bypassCache: true,
    });
    expect(markJobSuccessMock).toHaveBeenCalledWith(
      'job-int-1',
      expect.objectContaining({
        mode: 'INTEGRATION_SCAN_APIS',
        snapshotId: 'snap-2',
        endpointCount: 1,
        sourceFilesCount: 3,
      }),
    );
    expect(markJobFailedMock).not.toHaveBeenCalled();
  });

  test('resolveOperationTestDomain distinguishes PARSE_COVERAGE unit vs integration modes', async () => {
    const {
      resolveOperationTestDomain,
      areSameTypeOperationsIncompatible,
    } = await import('../utils/projectOperationConcurrency.js');

    expect(
      resolveOperationTestDomain('PARSE_COVERAGE', { mode: 'UNIT_SCAN_FUNCTIONS' }),
    ).toBe('UNIT');
    expect(
      resolveOperationTestDomain('PARSE_COVERAGE', { mode: 'INTEGRATION_SCAN_APIS' }),
    ).toBe('INTEGRATION');
    expect(
      areSameTypeOperationsIncompatible(
        'PARSE_COVERAGE',
        { mode: 'UNIT_SCAN_FUNCTIONS' },
        { mode: 'INTEGRATION_SCAN_APIS' },
      ),
    ).toBe(false);
    expect(
      areSameTypeOperationsIncompatible(
        'PARSE_COVERAGE',
        { mode: 'UNIT_SCAN_FUNCTIONS' },
        { mode: 'UNIT_SCAN_FUNCTIONS' },
      ),
    ).toBe(true);
  });
});

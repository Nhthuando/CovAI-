import { jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';

const markJobRunning = jest.fn();
const markJobSuccess = jest.fn();
const markJobFailed = jest.fn();
const updateJobProgress = jest.fn();
const getJobById = jest.fn();
const addJobLog = jest.fn();
const saveJobOutput = jest.fn();
const appendJobOutput = jest.fn();
const runSupertest = jest.fn();
const parseCoverageSummary = jest.fn();
const storeCoverageOutputs = jest.fn();
const parseCoverageFilesForSnapshot = jest.fn();
const parseCoverageFunctionsForSnapshot = jest.fn();
const mockAiTestFindMany = jest.fn();
const mockDockerRun = jest.fn().mockResolvedValue({ success: true, exitCode: 0, stdout: '', stderr: '' });

const mockPrisma = {
    aiTest: {
        findMany: mockAiTestFindMany,
    },
    testRun: {
        create: jest.fn().mockResolvedValue({}),
        findFirst: jest.fn(),
    },
};

await jest.unstable_mockModule('../config/prisma.js', () => ({
    default: mockPrisma,
}));
await jest.unstable_mockModule('../services/job.service.js', () => ({
    markJobRunning, markJobSuccess, markJobFailed, updateJobProgress, getJobById, addJobLog,
}));
await jest.unstable_mockModule('../services/jobOutput.service.js', () => ({ saveJobOutput, appendJobOutput }));
await jest.unstable_mockModule('../services/dockerRunner.service.js', () => ({
    dockerRunner: { run: mockDockerRun }
}));
await jest.unstable_mockModule('../services/supertestRunner.service.js', () => ({ runSupertest }));
await jest.unstable_mockModule('../services/coverageSummaryParser.service.js', () => ({ parseCoverageSummary }));
await jest.unstable_mockModule('../services/coverageStorage.service.js', () => ({ storeCoverageOutputs }));
await jest.unstable_mockModule('../services/coverageFileParser.service.js', () => ({ parseCoverageFilesForSnapshot }));
await jest.unstable_mockModule('../services/coverageFunctionParser.service.js', () => ({ parseCoverageFunctionsForSnapshot }));
const { processSupertestCoverageJob } = await import('../services/supertestCoverageJob.service.js');

describe('supertestCoverageJob.service', () => {
    let rootDir;

    beforeEach(() => {
        jest.clearAllMocks();
        mockPrisma.aiTest.findMany.mockResolvedValue([
            { filePath: 'api.test.js', metaJson: JSON.stringify({ framework: 'SUPERTEST', status: 'APPROVED' }) }
        ]);
        markJobRunning.mockResolvedValue(undefined);
        markJobSuccess.mockResolvedValue(undefined);
        markJobFailed.mockResolvedValue(undefined);
        updateJobProgress.mockResolvedValue(undefined);
        addJobLog.mockResolvedValue(undefined);
        saveJobOutput.mockResolvedValue(undefined);
        mockAiTestFindMany.mockResolvedValue([
            {
                filePath: 'api.test.js',
                metaJson: { framework: 'SUPERTEST', status: 'APPROVED' },
            },
        ]);
        rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'supertest-job-'));
        fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify({ devDependencies: { supertest: '^7.0.0' } }));
        fs.writeFileSync(path.join(rootDir, 'app.js'), "module.exports = {};\n");
        fs.writeFileSync(path.join(rootDir, 'api.test.js'), "import request from 'supertest';");
        getJobById.mockResolvedValue({
            snapshot: { rootDir, jestConfigPath: null }, snapshotId: 'snap1', projectId: 'proj1', userId: 'user1',
        });
        runSupertest.mockResolvedValue({ coverageDir: path.join(rootDir, 'coverage') });
        parseCoverageSummary.mockResolvedValue({
            total: { lines: { pct: 80 }, branches: { pct: 80 }, functions: { pct: 80 }, statements: { pct: 80 } },
        });
        storeCoverageOutputs.mockResolvedValue({ baseStoragePath: 'path/to/storage' });
        parseCoverageFilesForSnapshot.mockResolvedValue(undefined);
        parseCoverageFunctionsForSnapshot.mockResolvedValue(undefined);
        fs.mkdirSync(path.join(rootDir, 'coverage'));
        fs.writeFileSync(path.join(rootDir, 'coverage', 'coverage-summary.json'), JSON.stringify({ total: {} }));
        fs.writeFileSync(path.join(rootDir, 'coverage', 'coverage-final.json'), JSON.stringify({}));
        mockPrisma.aiTest.findMany.mockResolvedValue([
            { filePath: 'api.test.js', metaJson: JSON.stringify({ framework: 'SUPERTEST', status: 'APPROVED' }) }
        ]);
        mockPrisma.testRun.create.mockResolvedValue({});
        mockPrisma.testRun.findFirst.mockResolvedValue(null);
    });

    afterEach(() => fs.rmSync(rootDir, { recursive: true, force: true }));

    test('runs only detected Supertest files and stores its coverage result', async () => {
        await processSupertestCoverageJob('job123');

        expect(markJobFailed).not.toHaveBeenCalled();
        expect(markJobRunning).toHaveBeenCalledWith('job123');
        expect(runSupertest).toHaveBeenCalledWith('job123', rootDir, null, [path.join(rootDir, 'api.test.js')], { skipPrismaGenerate: true });
        expect(markJobSuccess).toHaveBeenCalledWith('job123', expect.objectContaining({
            coverage: expect.objectContaining({ lines: 80 }),
        }));
        expect(markJobFailed).not.toHaveBeenCalled();
    });

    test('preserves unit rows and publishes integration file coverage when a unit run exists', async () => {
        const fileCoverage = { filePath: 'a.js', linesPct: 1, branchesPct: 2, funcsPct: 3, stmtsPct: 4 };
        mockPrisma.testRun.findFirst.mockResolvedValue({ id: 'r' });
        parseCoverageFilesForSnapshot.mockResolvedValue({
            files: [{ snapshotId: 's', ...fileCoverage }],
        });

        await processSupertestCoverageJob('job123');

        expect(parseCoverageFilesForSnapshot).toHaveBeenCalledWith(expect.objectContaining({
            preserveUnitRows: true,
        }));
        expect(parseCoverageFunctionsForSnapshot).toHaveBeenCalledWith(expect.objectContaining({
            preserveUnitRows: true,
        }));
        expect(markJobSuccess).toHaveBeenCalledWith('job123', expect.objectContaining({
            fileCoverages: [fileCoverage],
        }));
    });

    test('TC_INT_RUN_01 & TC_INT_RUN_09: honors singular targetEndpoint without bogus testNamePattern and forwards tx into coverage parsers', async () => {
        const healthPath = path.join(rootDir, 'health.supertest.spec.js');
        fs.writeFileSync(
            healthPath,
            "const supertest = require('supertest');\nconst app = require('./app');\ndescribe('Health check', () => {\n  it('returns 200', async () => {\n    const res = await supertest(app).get('/health');\n    expect(res.status).toBe(200);\n  });\n});\n",
        );
        mockPrisma.aiTest.findMany.mockResolvedValue([]);
        getJobById.mockResolvedValue({
            snapshot: { rootDir, jestConfigPath: null },
            snapshotId: 'snap1',
            projectId: 'proj1',
            userId: 'user1',
            payloadJson: JSON.stringify({ targetEndpoint: 'GET /health' }),
        });

        await processSupertestCoverageJob('job123');

        expect(markJobFailed).not.toHaveBeenCalled();
        expect(runSupertest).toHaveBeenCalledWith(
            'job123',
            rootDir,
            null,
            [healthPath],
            { testNamePattern: 'returns 200', skipPrismaGenerate: true },
        );
        expect(parseCoverageSummary).toHaveBeenCalledWith(
            path.join(rootDir, 'coverage'),
            'snap1',
            expect.objectContaining({
                rootDir,
                db: mockPrisma,
                skipSummaryUpsert: true,
                skipFileUpsert: true,
            }),
        );
        expect(parseCoverageFilesForSnapshot).toHaveBeenCalledWith(
            expect.objectContaining({ db: mockPrisma }),
        );
        expect(parseCoverageFunctionsForSnapshot).toHaveBeenCalledWith(
            expect.objectContaining({ db: mockPrisma }),
        );
        expect(markJobSuccess).toHaveBeenCalledWith(
            'job123',
            expect.objectContaining({
                analyzedEndpoints: ['GET /HEALTH'],
                coverage: expect.objectContaining({ lines: 80 }),
            }),
        );
    });

});

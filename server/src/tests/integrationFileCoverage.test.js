import { expect, it } from "@jest/globals";
import {
  applyIntegrationFileCoverage,
  computeFilteredIntegrationCoverage,
  extractMeasuredIntegrationFileCoverages,
  isBackendHttpIntegrationFile,
} from "../services/integrationFileCoverage.service.js";

const job = (resultJson) => ({ type: "SUPERTEST_COVERAGE", status: "SUCCESS", resultJson });

it("overlays the newest measurement for each file and appends files missing from the shared rows", () => {
  const newest = { filePath: "a.js", linesPct: 1, branchesPct: 2, funcsPct: 3, stmtsPct: 4 };
  const extra = { ...newest, filePath: "b.js" };
  const shared = { id: "file-1", ...newest, linesPct: 90, branchesPct: 91, funcsPct: 92, stmtsPct: 93 };
  const untouched = { ...shared, filePath: "c.js" };

  expect(applyIntegrationFileCoverage([shared, untouched], [
    job(JSON.stringify({ fileCoverages: [newest] })),
    job({ fileCoverages: [{ ...newest, linesPct: 50 }, extra] }),
  ])).toEqual([{ id: "file-1", ...newest }, untouched, extra]);
});

it("ignores malformed, legacy, non-Supertest, and unsuccessful jobs", () => {
  const shared = [{ filePath: "a.js", linesPct: 90 }];
  const resultJson = { fileCoverages: [{ filePath: "a.js", linesPct: 1 }] };

  expect(applyIntegrationFileCoverage(shared, [
    job("{invalid"),
    job({ coverage: { lines: 1 } }),
    { ...job(resultJson), type: "COVERAGE_PIPELINE" },
    { ...job(resultJson), status: "FAILED" },
  ])).toEqual(shared);
});

it("computes uninflated backend HTTP integration coverage and excludes frontend/cron/socket/worker files", () => {
  expect(isBackendHttpIntegrationFile("server/src/services/article.service.js")).toBe(true);
  expect(isBackendHttpIntegrationFile("public/app.js")).toBe(false);
  expect(isBackendHttpIntegrationFile("extension/content.js")).toBe(false);
  expect(isBackendHttpIntegrationFile("server/src/cron/cleanup.cron.js")).toBe(false);
  expect(isBackendHttpIntegrationFile("server/src/config/socket.js")).toBe(false);
  expect(isBackendHttpIntegrationFile("backend/src/worker.js")).toBe(false);

  const summary = {
    total: {
      lines: { total: 200, covered: 90, pct: 45 },
      branches: { total: 200, covered: 110, pct: 55 },
      functions: { total: 110, covered: 109, pct: 99 },
      statements: { total: 200, covered: 90, pct: 45 },
    },
    "server/src/routes/item.routes.js": {
      lines: { total: 10, covered: 10, pct: 100 },
      branches: { total: 0, covered: 0, pct: 100 },
      functions: { total: 0, covered: 0, pct: 100 },
      statements: { total: 10, covered: 10, pct: 100 },
    },
    "server/src/services/item.service.js": {
      lines: { total: 90, covered: 85, pct: 94.44 },
      branches: { total: 20, covered: 18, pct: 90 },
      functions: { total: 10, covered: 9, pct: 90 },
      statements: { total: 90, covered: 85, pct: 94.44 },
    },
    "server/src/cron/cleanup.cron.js": {
      lines: { total: 50, covered: 0, pct: 0 },
      branches: { total: 10, covered: 0, pct: 0 },
      functions: { total: 4, covered: 0, pct: 0 },
      statements: { total: 50, covered: 0, pct: 0 },
    },
    "public/app.js": {
      lines: { total: 50, covered: 0, pct: 0 },
      branches: { total: 10, covered: 0, pct: 0 },
      functions: { total: 4, covered: 0, pct: 0 },
      statements: { total: 50, covered: 0, pct: 0 },
    },
  };

  const filtered = computeFilteredIntegrationCoverage(summary);
  expect(filtered.total.lines).toEqual({ total: 100, covered: 95, skipped: 0, pct: 95 });
  expect(filtered.total.branches).toEqual({ total: 20, covered: 18, skipped: 0, pct: 90 });
  expect(filtered.total.functions).toEqual({ total: 10, covered: 9, skipped: 0, pct: 90 });
  expect(filtered.total.statements).toEqual({ total: 100, covered: 95, skipped: 0, pct: 95 });
  expect(filtered.files.map((f) => f.filePath)).toEqual([
    "server/src/routes/item.routes.js",
    "server/src/services/item.service.js",
  ]);

  const isolated = extractMeasuredIntegrationFileCoverages([
    job({
      fileCoverages: [
        { filePath: "server/src/services/item.service.js", linesPct: 94.44 },
        { filePath: "public/app.js", linesPct: 100 },
        { filePath: "server/src/config/socket.js", linesPct: 0 },
      ],
    }),
  ]);
  expect(isolated).toEqual([
    { filePath: "server/src/services/item.service.js", linesPct: 94.44 },
  ]);
});

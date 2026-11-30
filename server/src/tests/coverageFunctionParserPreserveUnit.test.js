import fs from "fs";
import os from "os";
import path from "path";
import { expect, it, jest } from "@jest/globals";

const snapshotId = "snap-1";
const servicePath = "server/services/productService.js";
const routePath = "server/routes/cartRoutes.js";
const coverageFunction = {
  findMany: jest.fn().mockResolvedValue([{ filePath: servicePath }, { filePath: routePath }]),
  deleteMany: jest.fn(),
  createMany: jest.fn(),
};

const mockFindFirstSnapshot = jest.fn().mockResolvedValue({ id: snapshotId });

jest.unstable_mockModule("../config/prisma.js", () => ({
  default: {
    projectSnapshot: { findFirst: mockFindFirstSnapshot },
    $transaction: jest.fn(async (run) => run({ coverageFunction })),
  },
}));

jest.unstable_mockModule("../services/projectAccess.service.js", () => ({
  resolveProjectAccess: jest.fn().mockResolvedValue({}),
  membershipWhere: jest.fn().mockReturnValue({}),
  withProjectGuard: jest.fn((fn) => fn),
  invalidateProjectAccessCache: jest.fn(),
}));

jest.unstable_mockModule("../services/projectOperationWorkspace.service.js", () => ({
  operationSnapshot: (snapshot) => snapshot,
  currentProjectOperation: () => null,
  stagePreparedPublication: jest.fn(),
  assertProjectOperationActive: jest.fn(),
  withOperationPublishGuard: jest.fn((fn) => fn()),
  withOperationWorkspace: jest.fn(),
  runJobInOperationWorkspace: jest.fn(),
  runImmediateCheckpoint: jest.fn(),
  beginPreparedPublications: jest.fn(),
  stagePreparedFailure: jest.fn(),
  stagePreparedValue: jest.fn(),
  flushPreparedPublications: jest.fn(),
  deferPreparedCommit: jest.fn(),
  deliverPreparedCommits: jest.fn(),
  cleanupStaleOperationWorkspaces: jest.fn(),
}));

const { parseCoverageFunctionsForSnapshot } = await import("../services/coverageFunctionParser.service.js");

it("preserves existing business-logic functions while replacing integration route functions", async () => {
  const routeFunction = { functionName: "getCart", startLine: 3, endLine: 5, hit: 2 };
  await parseCoverageFunctionsForSnapshot({
    projectId: "proj-1",
    snapshotId,
    userId: "user-1",
    preserveUnitRows: true,
    coverageReport: {
      [servicePath]: { functions: [{ name: "getProduct", hit: 1 }] },
      [routePath]: { functions: [{ name: routeFunction.functionName, ...routeFunction }] },
    },
  });

  expect(coverageFunction.deleteMany).toHaveBeenCalledTimes(1);
  expect(coverageFunction.deleteMany).toHaveBeenCalledWith({
    where: { snapshotId, filePath: { in: [routePath] } },
  });
  expect(coverageFunction.createMany).toHaveBeenCalledTimes(1);
  expect(coverageFunction.createMany).toHaveBeenCalledWith({
    data: [{ snapshotId, filePath: routePath, ...routeFunction }],
    skipDuplicates: true,
  });
});

it("TC_AST_18: resolves Istanbul (anonymous_0) via source line fallback, returns covered boolean, and controller returns HTTP 200", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "covai-tc-ast-18-"));
  const srcDir = path.join(tmpDir, "src");
  fs.mkdirSync(srcDir, { recursive: true });
  const targetFile = path.join(srcDir, "orderController.js");
  const lines = Array.from({ length: 11 }, (_, i) => `// line ${i + 1}`);
  lines.push("export const submitOrder = async (req) => {");
  lines.push("  return { ok: true };");
  lines.push("};");
  fs.writeFileSync(targetFile, lines.join("\n"), "utf8");

  mockFindFirstSnapshot.mockResolvedValueOnce({ id: snapshotId, rootDir: tmpDir });
  coverageFunction.deleteMany.mockClear();
  coverageFunction.createMany.mockClear();

  try {
    const { default: projectController } = await import("../controllers/project.controller.js");
    const req = {
      params: { id: "proj-1" },
      user: { id: "user-1" },
      body: {
        snapshotId,
        coverageReport: {
          "src/orderController.js": {
            fnMap: {
              0: {
                name: "(anonymous_0)",
                line: 12,
                loc: { start: { line: 12, column: 27 }, end: { line: 14, column: 1 } },
              },
              1: {
                name: "helperZero",
                line: 20,
                loc: { start: { line: 20, column: 0 }, end: { line: 22, column: 1 } },
              },
            },
            f: { 0: 3, 1: 0 },
          },
        },
      },
    };
    const res = {
      statusCode: null,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        this.body = payload;
        return this;
      },
    };

    await projectController.parseCoverageFunctions(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.totalFunctions).toBe(2);
    expect(res.body.data.functions).toEqual([
      expect.objectContaining({
        snapshotId,
        filePath: "src/orderController.js",
        functionName: "submitOrder",
        startLine: 12,
        endLine: 14,
        hit: 3,
        covered: true,
      }),
      expect.objectContaining({
        snapshotId,
        filePath: "src/orderController.js",
        functionName: "helperZero",
        startLine: 20,
        endLine: 22,
        hit: 0,
        covered: false,
      }),
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

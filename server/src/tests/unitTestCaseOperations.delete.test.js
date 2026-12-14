import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, jest, beforeEach } from "@jest/globals";

const mockTestRunFindMany = jest.fn();
const mockTestRunUpdate = jest.fn();
const mockTestScenarioFindMany = jest.fn();
const mockTestScenarioDeleteMany = jest.fn();
const mockJobFindMany = jest.fn();
const mockJobUpdate = jest.fn();
const mockStructureFindUnique = jest.fn();
const mockStructureUpdate = jest.fn();

await jest.unstable_mockModule("../config/prisma.js", () => ({
  default: {
    testRun: {
      findMany: mockTestRunFindMany,
      update: mockTestRunUpdate,
    },
    testScenario: {
      findMany: mockTestScenarioFindMany,
      deleteMany: mockTestScenarioDeleteMany,
    },
    job: {
      findMany: mockJobFindMany,
      update: mockJobUpdate,
    },
    projectStructureAnalysis: {
      findUnique: mockStructureFindUnique,
      update: mockStructureUpdate,
    },
  },
}));

const { bulkDeleteUnitTestCases, deleteUnitTestCase, extractUnitTestBlocks } =
  await import("../services/unitTestCaseOperations.service.js");

describe("Unit Test Case Deletion (Disk, Multi-Run TestScenario, Draft Suggestions, On-Disk JSON)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockTestRunFindMany.mockResolvedValue([]);
    mockTestRunUpdate.mockResolvedValue({ id: "run-1" });
    mockTestScenarioFindMany.mockResolvedValue([]);
    mockTestScenarioDeleteMany.mockResolvedValue({ count: 0 });
    mockJobFindMany.mockResolvedValue([]);
    mockJobUpdate.mockResolvedValue({ id: "job-1" });
    mockStructureFindUnique.mockResolvedValue(null);
    mockStructureUpdate.mockResolvedValue({ snapshotId: "snap-1" });
  });

  it("slices out deleted block, cleans ancestor-prefixed TestScenario rows across JEST & VITEST runs, and prunes jest-results.json", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "covai-unit-del-"));
    try {
      const testRel = "tests/unit/order.service.test.js";
      const testAbs = path.join(tmpDir, testRel);
      fs.mkdirSync(path.dirname(testAbs), { recursive: true });
      fs.writeFileSync(
        testAbs,
        [
          'import { describe, it, expect } from "@jest/globals";',
          'describe("OrderService", () => {',
          '  it("calculates subtotal accurately", () => {',
          "    expect(10 + 20).toBe(30);",
          "  });",
          '  it("rejects negative quantity", () => {',
          "    expect(() => { throw new Error('bad'); }).toThrow();",
          "  });",
          "});",
        ].join("\n"),
        "utf8",
      );

      const covDir = path.join(tmpDir, "coverage", "unit");
      fs.mkdirSync(covDir, { recursive: true });
      const jestResPath = path.join(covDir, "jest-results.json");
      fs.writeFileSync(
        jestResPath,
        JSON.stringify({
          testResults: [
            {
              name: testAbs,
              assertionResults: [
                { title: "calculates subtotal accurately", fullName: "OrderService > calculates subtotal accurately", status: "passed" },
                { title: "rejects negative quantity", fullName: "OrderService > rejects negative quantity", status: "passed" },
              ],
            },
          ],
        }),
        "utf8",
      );

      mockTestRunFindMany.mockResolvedValue([
        { id: "run-jest", totalTests: 2, passedTests: 2, failedTests: 0 },
        { id: "run-vitest", totalTests: 1, passedTests: 1, failedTests: 0 },
      ]);
      mockTestScenarioFindMany
        .mockResolvedValueOnce([
          { id: "sc-1", title: "OrderService > calculates subtotal accurately", testFile: testRel, status: "PASSED" },
          { id: "sc-2", title: "OrderService > rejects negative quantity", testFile: testRel, status: "PASSED" },
        ])
        .mockResolvedValueOnce([
          { id: "sc-3", title: "OrderService rejects negative quantity", testFile: testRel, status: "PASSED" },
        ]);

      const res = await deleteUnitTestCase({
        snapshot: { id: "snap-1", projectId: "proj-1", rootDir: tmpDir },
        sourceFile: "src/order.service.js",
        testFile: testRel,
        testName: "rejects negative quantity",
      });

      expect(res.deletedFile).toBe(false);
      expect(res.remainingCount).toBe(1);
      const remainingBlocks = extractUnitTestBlocks(fs.readFileSync(testAbs, "utf8"));
      expect(remainingBlocks.map((b) => b.title)).toEqual(["calculates subtotal accurately"]);

      // Both TestRuns (JEST with " > " and VITEST with space prefix) had matching TestScenarios deleted
      expect(mockTestScenarioDeleteMany).toHaveBeenCalledTimes(2);
      expect(mockTestScenarioDeleteMany).toHaveBeenNthCalledWith(1, { where: { id: { in: ["sc-2"] } } });
      expect(mockTestScenarioDeleteMany).toHaveBeenNthCalledWith(2, { where: { id: { in: ["sc-3"] } } });

      // On-disk jest-results.json was pruned too
      const updatedJson = JSON.parse(fs.readFileSync(jestResPath, "utf8"));
      expect(updatedJson.testResults[0].assertionResults).toHaveLength(1);
      expect(updatedJson.testResults[0].assertionResults[0].title).toBe("calculates subtotal accurately");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("unlinks 0-test files on disk and purges draft-preview TestScenarios + UNIT_TEST_SUGGEST persisted drafts without touching surviving disk files", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "covai-unit-draft-del-"));
    try {
      const testRel = "tests/unit/cart.test.js";
      const testAbs = path.join(tmpDir, testRel);
      fs.mkdirSync(path.dirname(testAbs), { recursive: true });
      fs.writeFileSync(
        testAbs,
        'describe("Cart", () => { it("keeps existing disk test", () => { expect(1).toBe(1); }); });\n',
        "utf8",
      );

      mockTestRunFindMany.mockResolvedValue([
        { id: "run-draft-preview", totalTests: 2, passedTests: 2, failedTests: 0 },
      ]);
      mockTestScenarioFindMany.mockResolvedValue([
        { id: "sc-disk", title: "Cart > keeps existing disk test", testFile: testRel, status: "PASSED" },
        { id: "sc-draft", title: "Cart > draft scenario to remove", testFile: testRel, status: "PASSED" },
      ]);
      mockJobFindMany.mockResolvedValue([
        {
          id: "job-sug-1",
          resultJson: JSON.stringify({
            suggestions: [
              {
                sourceFile: "src/cart.js",
                testFile: testRel,
                fullUpdatedContent:
                  'describe("Cart", () => { it("draft scenario to remove", () => { expect(2).toBe(2); }); });',
                testCases: [{ title: "draft scenario to remove" }],
              },
            ],
          }),
        },
      ]);

      const draftRes = await bulkDeleteUnitTestCases({
        snapshot: { id: "snap-1", projectId: "proj-1", rootDir: tmpDir },
        items: [
          {
            sourceFile: "src/cart.js",
            testFile: testRel,
            testName: "draft scenario to remove",
            isDraft: true,
          },
        ],
      });

      expect(draftRes.deletedCount).toBe(1);
      // Disk file remains intact
      expect(fs.existsSync(testAbs)).toBe(true);
      // Draft preview TestScenario was removed
      expect(mockTestScenarioDeleteMany).toHaveBeenCalledWith({ where: { id: { in: ["sc-draft"] } } });
      // UNIT_TEST_SUGGEST persisted suggestion was pruned so reload won't resurrect it
      expect(mockJobUpdate).toHaveBeenCalledWith({
        where: { id: "job-sug-1" },
        data: { resultJson: JSON.stringify({ suggestions: [] }) },
        select: { id: true },
      });

      // Now delete the last remaining disk test -> unlinks 0-test file cleanly
      const diskRes = await bulkDeleteUnitTestCases({
        snapshot: { id: "snap-1", projectId: "proj-1", rootDir: tmpDir },
        items: [
          {
            sourceFile: "src/cart.js",
            testFile: testRel,
            testName: "keeps existing disk test",
          },
        ],
      });
      expect(diskRes.deletedFiles).toContain(testRel);
      expect(fs.existsSync(testAbs)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

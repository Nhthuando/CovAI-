import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { jest } from "@jest/globals";
import prisma from "../config/prisma.js";
import { bulkDeleteUnitTestCases } from "../services/unitTestCaseOperations.service.js";
import { bulkDeleteSystemTestCases } from "../services/systemTestCaseOperations.service.js";
import { bulkDeleteScenariosService } from "../services/scenarioManager.service.js";

describe("Phase 5 Physical Scenario Deletion + Version History (Unit, Integration, System)", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("bulkDeleteUnitTestCases removes targeted test blocks, saves Version History, and deletes empty test files", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "covai-p5-unit-"));
    try {
      const testRel = "tests/unit/math.test.js";
      const testAbs = path.join(tmpDir, testRel);
      fs.mkdirSync(path.dirname(testAbs), { recursive: true });
      fs.writeFileSync(
        testAbs,
        [
          "import { describe, it, expect } from 'vitest';",
          "describe('math utils', () => {",
          "  it('adds two numbers', () => {",
          "    expect(1 + 2).toBe(3);",
          "  });",
          "  it('subtracts two numbers', () => {",
          "    expect(5 - 2).toBe(3);",
          "  });",
          "});",
          "",
        ].join("\n"),
        "utf8",
      );

      jest.spyOn(prisma.testRun, "findFirst").mockResolvedValue(null);
      jest
        .spyOn(prisma.projectStructureAnalysis, "findUnique")
        .mockResolvedValue(null);

      const snapshot = {
        id: "snap-unit-del-1",
        projectId: "proj-unit-del-1",
        rootDir: tmpDir,
      };

      const res1 = await bulkDeleteUnitTestCases({
        snapshot,
        items: [
          {
            sourceFile: "src/math.js",
            testFile: testRel,
            testName: "adds two numbers",
          },
        ],
      });
      expect(res1.deletedCount).toBe(1);
      expect(res1.modifiedFiles).toEqual([testRel]);
      const afterFirst = fs.readFileSync(testAbs, "utf8");
      expect(afterFirst).not.toContain("adds two numbers");
      expect(afterFirst).toContain("subtracts two numbers");
      expect(
        fs.existsSync(path.join(tmpDir, ".covai_test_versions", "manifest.json")),
      ).toBe(true);

      const res2 = await bulkDeleteUnitTestCases({
        snapshot,
        items: [
          {
            sourceFile: "src/math.js",
            testFile: testRel,
            testName: "subtracts two numbers",
          },
        ],
      });
      expect(res2.deletedCount).toBe(1);
      expect(res2.deletedFiles).toEqual([testRel]);
      expect(fs.existsSync(testAbs)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("bulkDeleteSystemTestCases physically removes selected Playwright blocks and unlinks empty spec files", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "covai-p5-sys-"));
    try {
      const specRel = "tests/system/storefront.spec.js";
      const specAbs = path.join(tmpDir, specRel);
      fs.mkdirSync(path.dirname(specAbs), { recursive: true });
      fs.writeFileSync(
        specAbs,
        [
          "import { test, expect } from '@playwright/test';",
          "test.describe('Storefront', () => {",
          "  test('renders hero banner', async ({ page }) => {",
          "    await page.goto('/');",
          "    await expect(page.locator('h1')).toBeVisible();",
          "  });",
          "  test('opens cart drawer', async ({ page }) => {",
          "    await page.goto('/cart');",
          "    await expect(page.locator('main')).toBeVisible();",
          "  });",
          "});",
          "",
        ].join("\n"),
        "utf8",
      );

      jest.spyOn(prisma.testRun, "findFirst").mockResolvedValue(null);
      if (prisma.systemScenario) {
        jest
          .spyOn(prisma.systemScenario, "findMany")
          .mockResolvedValue([]);
      }
      const origTx = prisma.$transaction;
      prisma.$transaction = jest.fn(async () => undefined);
      try {

      const snapshot = {
        id: "snap-sys-del-1",
        projectId: "proj-sys-del-1",
        rootDir: tmpDir,
      };

      const res1 = await bulkDeleteSystemTestCases({
        snapshot,
        userId: "user-1",
        items: [{ testFile: specRel, testName: "renders hero banner" }],
      });
      expect(res1.deletedCount).toBe(1);
      expect(fs.readFileSync(specAbs, "utf8")).not.toContain(
        "renders hero banner",
      );
      expect(fs.readFileSync(specAbs, "utf8")).toContain("opens cart drawer");

      const res2 = await bulkDeleteSystemTestCases({
        snapshot,
        userId: "user-1",
        items: [{ testFile: specRel, testName: "opens cart drawer" }],
      });
      expect(res2.deletedCount).toBe(1);
      expect(res2.deletedFiles).toEqual([specRel]);
      expect(fs.existsSync(specAbs)).toBe(false);
      } finally {
        prisma.$transaction = origTx;
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("bulkDeleteScenariosService physically deletes integration test blocks on disk and saves Version History", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "covai-p5-int-"));
    try {
      const intRel = "tests/integration/orders.test.js";
      const intAbs = path.join(tmpDir, intRel);
      fs.mkdirSync(path.dirname(intAbs), { recursive: true });
      fs.writeFileSync(
        intAbs,
        [
          "import request from 'supertest';",
          "describe('Orders API', () => {",
          "  it('GET /api/orders returns 200', async () => {",
          "    expect(200).toBe(200);",
          "  });",
          "  it('POST /api/orders returns 400 on invalid payload', async () => {",
          "    expect(400).toBe(400);",
          "  });",
          "});",
          "",
        ].join("\n"),
        "utf8",
      );

      jest.spyOn(prisma.projectSnapshot, "findUnique").mockResolvedValue({
        id: "snap-int-del-1",
        projectId: "proj-int-del-1",
        rootDir: tmpDir,
        storagePath: tmpDir,
      });
      jest.spyOn(prisma.project, "findFirst").mockResolvedValue({
        id: "proj-int-del-1",
        ownerId: "user-1",
        workspaceRevision: 0,
      });
      jest.spyOn(prisma.aiTest, "findMany").mockResolvedValue([]);
      const origTx = prisma.$transaction;
      prisma.$transaction = jest.fn(async (fn) =>
        fn({
          aiTest: { delete: jest.fn(), deleteMany: jest.fn(), update: jest.fn() },
          projectStructureAnalysis: {
            findUnique: jest.fn().mockResolvedValue(null),
            upsert: jest.fn().mockResolvedValue({}),
          },
          testScenario: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
          project: { update: jest.fn().mockResolvedValue({ id: "proj-int-del-1" }) },
        }),
      );
      try {
      const res = await bulkDeleteScenariosService({
        snapshotId: "snap-int-del-1",
        userId: "user-1",
        includeProjectScenarios: true,
        scenarios: [
          {
            origin: "PROJECT_EXISTING",
            filePath: intRel,
            testName: "GET /api/orders returns 200",
          },
        ],
      });

      expect(res.deletedCount).toBe(1);
      const after = fs.readFileSync(intAbs, "utf8");
      expect(after).not.toContain("GET /api/orders returns 200");
      expect(after).toContain("POST /api/orders returns 400 on invalid payload");
      expect(
        fs.existsSync(path.join(tmpDir, ".covai_test_versions", "manifest.json")),
      ).toBe(true);
      } finally {
        prisma.$transaction = origTx;
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

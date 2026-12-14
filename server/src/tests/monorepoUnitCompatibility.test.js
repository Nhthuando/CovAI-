import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isBusinessLogicSourceFile,
  isTestFilePath,
} from "../utils/businessLogicFileDetector.js";
import { classifyTestFile } from "../utils/testingFrameworkDetector.js";
import { classifyUnitTestPath } from "../services/unitTestFilePolicy.service.js";
import { findVitestConfig, groupVitestProjects } from "../services/vitestProjectGroups.service.js";
import { assembleUnitTestCandidate } from "../services/unitTestChangeSet.service.js";
import { rebaseGeneratedTestModulePaths } from "../services/testSanitizer.service.js";
import { repairLocalSpecifiers } from "../utils/localSpecifierRepair.js";
import { existingTestContractsPreserved } from "../services/unitTestVerification.service.js";
import { filterDiscoveredUnitFiles, materializeDraftTestsForRun, restoreDraftTestsForRun } from "../services/runTestsJob.service.js";

describe("Monorepo & Modern Workspace Unit Test Compatibility", () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "covai-monorepo-compat-"));
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("does not misclassify domain modules starting with test-* or inside src/modules/uploads", () => {
    expect(isTestFilePath("apps/api/src/modules/test-rides/test-rides.service.js")).toBe(false);
    expect(isTestFilePath("apps/api/src/modules/test-rides/test-rides.repository.js")).toBe(false);
    expect(isTestFilePath("packages/shared/src/schemas/test-ride.schema.js")).toBe(false);
    expect(isBusinessLogicSourceFile("apps/api/src/modules/test-rides/test-rides.service.js")).toBe(true);
    expect(isBusinessLogicSourceFile("apps/api/src/modules/uploads/uploads.service.js")).toBe(true);
    expect(isBusinessLogicSourceFile("apps/api/src/modules/auth/auth.routes.js")).toBe(false);
    expect(isBusinessLogicSourceFile("apps/api/prisma/seed.js")).toBe(false);
    expect(isBusinessLogicSourceFile("apps/api/scripts/entrypoint.mjs")).toBe(false);
    expect(isBusinessLogicSourceFile("apps/api/src/index.js")).toBe(false);

    const uploadsSrc = path.join(tmpRoot, "apps/api/src/modules/uploads/uploads.service.js");
    fs.mkdirSync(path.dirname(uploadsSrc), { recursive: true });
    fs.writeFileSync(uploadsSrc, "export const createUploadUrl = () => 'https://example.com';\n", "utf8");

    const classified = classifyUnitTestPath(
      tmpRoot,
      "apps/api/src/modules/uploads/uploads.service.js",
      "vitest",
    );
    expect(classified.role).toBe("SOURCE");

    const rootUploads = classifyUnitTestPath(
      tmpRoot,
      "uploads/temp-avatar.js",
      "vitest",
    );
    expect(rootUploads.role).toBe("INVALID");
  });

  test("does not misclassify Vitest unit tests inside apps/api as supertest integration tests", () => {
    const content = "import { describe, it, expect } from 'vitest';\ndescribe('crypto', () => { it('hashes', () => expect(1).toBe(1)); });";
    expect(classifyTestFile(content, "apps/api/tests/oauth-crypto.test.js", ["vitest"])).toBe("vitest");
    expect(classifyTestFile(content, "apps/api/tests/integration/auth.test.js", ["vitest"])).toBe("supertest");
  });

  test("prefers vitest.unit.config.* / scripts['test:unit'] over integration-only vitest.config.*", () => {
    const apiDir = path.join(tmpRoot, "apps", "api");
    fs.mkdirSync(apiDir, { recursive: true });
    fs.writeFileSync(
      path.join(apiDir, "package.json"),
      JSON.stringify({
        name: "@sample/api",
        scripts: {
          "test:integration": "vitest run --config vitest.config.mjs",
          "test:unit": "vitest run --config vitest.unit.config.mjs",
        },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(apiDir, "vitest.config.mjs"),
      "export default { test: { include: ['tests/integration/**/*.test.js'] } };\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(apiDir, "vitest.unit.config.mjs"),
      "export default { test: { include: ['tests/unit/**/*.test.js'] } };\n",
      "utf8",
    );

    expect(findVitestConfig(apiDir)).toBe("vitest.unit.config.mjs");

    const pkgDir = path.join(tmpRoot, "packages", "shared");
    fs.mkdirSync(path.join(pkgDir, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({
        name: "@sample/shared",
        scripts: {
          "test:unit": "vitest run",
        },
      }),
      "utf8",
    );
    const testFile = "packages/shared/tests/schemas.test.js";
    fs.writeFileSync(path.join(tmpRoot, testFile), "import { test } from 'vitest'; test('ok', () => {});\n", "utf8");

    const groups = groupVitestProjects(tmpRoot, [testFile]);
    expect(groups.has(path.resolve(pkgDir))).toBe(true);

    const srcFile = "packages/shared/src/schemas/index.js";
    fs.mkdirSync(path.join(pkgDir, "src", "schemas"), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, srcFile), "export const x = 1;\n", "utf8");
    expect(classifyUnitTestPath(tmpRoot, srcFile, null).framework).toBe("vitest");
  });

  test("prevents duplicate top-level identifier declarations when merging into existing test file imports", () => {
    const original = [
      "import { describe, it, expect } from 'vitest';",
      "import { BikeCreateSchema } from '../src/index.js';",
      "",
      "describe('schemas', () => {",
      "  it('parses valid bike', () => {",
      "    expect(BikeCreateSchema).toBeDefined();",
      "  });",
      "});",
    ].join("\n");

    const proposed = [
      "import { describe, it, expect } from 'vitest';",
      "const { BikeCreateSchema } = await import('../src/schemas/index.js');",
      "",
      "describe('schemas', () => {",
      "  it('parses valid bike', () => {",
      "    expect(BikeCreateSchema).toBeDefined();",
      "  });",
      "  it('rejects invalid bike payload', () => {",
      "    expect(() => BikeCreateSchema.parse({})).toThrow();",
      "  });",
      "});",
    ].join("\n");

    const assembled = assembleUnitTestCandidate({
      original,
      proposed,
      testFile: "packages/shared/tests/schemas.test.js",
    });

    expect(assembled.content).toContain("rejects invalid bike payload");
    expect(assembled.content.match(/BikeCreateSchema/g)?.length).toBeGreaterThanOrEqual(2);
    expect(assembled.content).not.toContain("const { BikeCreateSchema }");
  });

  test("never routes a Vitest draft file into Jest even when stale client metadata says framework='jest'", () => {
    const testRel = "packages/shared/tests/schemas.test.js";
    const srcRel = "packages/shared/src/schemas/index.js";
    fs.mkdirSync(path.join(tmpRoot, "packages/shared/tests"), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, "packages/shared/src/schemas"), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, srcRel), "export const BikeCreateSchema = {};\n", "utf8");
    const vitestCode = "import { describe, expect, it } from 'vitest';\nimport { BikeCreateSchema } from '../src/schemas/index.js';\ndescribe('s', () => { it('ok', () => expect(BikeCreateSchema).toBeDefined()); });\n";
    fs.writeFileSync(path.join(tmpRoot, testRel), vitestCode, "utf8");

    const draftState = materializeDraftTestsForRun(tmpRoot, [
      { sourceFile: srcRel, testFile: testRel, framework: "jest", code: vitestCode },
    ]);
    try {
      expect(draftState.draftFrameworkByTestRel.get(testRel)).toBe("vitest");
      const filtered = filterDiscoveredUnitFiles({
        rootDir: tmpRoot,
        jestFiles: [],
        vitestFiles: [testRel],
        requestedTargetFiles: [srcRel],
        draftSourceByTestRel: draftState.draftSourceByTestRel,
        draftFrameworkByTestRel: new Map([[testRel, "jest"]]),
      });
      expect(filtered.jestFiles).toEqual([]);
      expect(filtered.vitestFiles).toEqual([testRel]);
    } finally {
      restoreDraftTestsForRun(draftState);
    }
  });

  test("rebases miscounted relative mock/import paths across nested tests/unit and src/modules folders", () => {
    const auditSrc = path.join(tmpRoot, "apps/api/src/modules/audit/audit.service.js");
    const accSrc = path.join(tmpRoot, "apps/api/src/modules/accessories/accessories.service.js");
    const accTestRel = "apps/api/tests/unit/modules/accessories/accessories.service.test.js";
    fs.mkdirSync(path.dirname(auditSrc), { recursive: true });
    fs.mkdirSync(path.dirname(accSrc), { recursive: true });
    fs.mkdirSync(path.dirname(path.join(tmpRoot, accTestRel)), { recursive: true });
    fs.writeFileSync(auditSrc, "export const recordAudit = () => {};\n", "utf8");
    fs.writeFileSync(accSrc, "import { recordAudit } from '../audit/audit.service.js';\nexport const list = () => recordAudit();\n", "utf8");

    const brokenTest = [
      "import { describe, it, expect, vi } from 'vitest';",
      "vi.mock('../../../modules/audit/audit.service.js', () => ({ recordAudit: vi.fn() }));",
      "import { list } from '../../../modules/accessories/accessories.service.js';",
      "describe('acc', () => { it('runs', () => expect(list).toBeDefined()); });",
    ].join("\n");

    const rebased = repairLocalSpecifiers(
      rebaseGeneratedTestModulePaths(brokenTest, {
        rootDir: tmpRoot,
        testFile: accTestRel,
        sourceFile: "apps/api/src/modules/accessories/accessories.service.js",
      }),
      {
        rootDir: tmpRoot,
        testFile: accTestRel,
        sourceFile: "apps/api/src/modules/accessories/accessories.service.js",
      },
    );

    expect(rebased).toContain("../../../../src/modules/audit/audit.service.js");
    expect(rebased).toContain("../../../../src/modules/accessories/accessories.service.js");
  });

  test("serializes BigInt literals in AST contract/changeset signatures without throwing", () => {
    const before = [
      "import { describe, it, expect } from 'vitest';",
      "describe('money', () => {",
      "  it('formats VND bigint', () => {",
      "    expect(15000000n + 500000n).toBe(15500000n);",
      "  });",
      "});",
    ].join("\n");
    const after = [
      "import { describe, it, expect } from 'vitest';",
      "describe('money', () => {",
      "  it('formats VND bigint', () => {",
      "    expect(15000000n + 500000n).toBe(15500000n);",
      "  });",
      "  it('handles zero bigint', () => {",
      "    expect(0n).toBe(0n);",
      "  });",
      "});",
    ].join("\n");

    expect(() => existingTestContractsPreserved(before, after)).not.toThrow();
    expect(existingTestContractsPreserved(before, after)).toBe(true);
    const merged = assembleUnitTestCandidate({
      original: before,
      proposed: after,
      testFile: "packages/shared/tests/money.test.js",
    });
    expect(merged.content).toContain("handles zero bigint");
  });
});

import fs from "fs";
import os from "os";
import path from "path";
import { jest } from "@jest/globals";

const mockProjectFindFirst = jest.fn().mockResolvedValue(null);
const mockSnapshotFindFirst = jest.fn().mockResolvedValue(null);
const mockCoverageFileFindMany = jest.fn().mockResolvedValue([]);

await jest.unstable_mockModule("../config/prisma.js", () => ({
    default: {
        project: { findFirst: mockProjectFindFirst, findUnique: mockProjectFindFirst },
        projectSnapshot: { findFirst: mockSnapshotFindFirst, findUnique: mockSnapshotFindFirst },
        coverageFile: { findMany: mockCoverageFileFindMany },
    },
}));

const {
    findAssociatedSourceFile,
    findExistingTestFile,
    findSourceOnDisk,
    generateFallbackUnitTests,
    suggestUnitTestcases,
    extractAstMetadata
} = await import("../services/unitTestSuggestion.service.js");
const { analyzeSourceAst } = await import("../services/businessLogicAstAnalyzer.service.js");
const { assembleUnitTestContext } = await import("../services/unitTestContextEngineering.service.js");

describe("unitTestSuggestion.service unit tests", () => {
    let tmpDir;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "covai-test-sugg-"));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    describe("findExistingTestFile", () => {
        test("finds existing test file in tests/<source>.test.js", () => {
            fs.mkdirSync(path.join(tmpDir, "tests"), { recursive: true });
            fs.writeFileSync(path.join(tmpDir, "tests", "calc.test.js"), "// existing calc test");

            const result = findExistingTestFile(tmpDir, "src/calc.js");
            expect(result.found).toBe(true);
            expect(result.relativePath).toBe("tests/calc.test.js");
            expect(result.content).toBe("// existing calc test");
        });

        test("defaults to tests/<source>.test.<ext> when no existing test file is found", () => {
            const result = findExistingTestFile(tmpDir, "src/controllers/auth.controller.js");
            expect(result.found).toBe(false);
            expect(result.relativePath).toBe("tests/controllers/auth.controller.test.js");
        });

        test("returns test file itself without nested .test.test.js extensions", () => {
            fs.mkdirSync(path.join(tmpDir, "tests"), { recursive: true });
            fs.writeFileSync(path.join(tmpDir, "tests", "api.supertest.test.js"), "// test content");

            const result = findExistingTestFile(tmpDir, "tests/api.supertest.test.js");
            expect(result.found).toBe(true);
            expect(result.relativePath).toBe("tests/api.supertest.test.js");
            expect(result.relativePath).not.toContain(".test.test.js");
        });
    });

    describe("generateFallbackUnitTests", () => {
        test("generates Jest test structure when framework is jest", () => {
            const result = generateFallbackUnitTests({
                framework: "jest",
                sourceFile: "src/calculator.js",
                baseName: "calculator",
                uncoveredLines: [15, 20],
                existingContent: ""
            });

            expect(result.explanation).toContain("JEST");
            expect(result.fullUpdatedContent).toContain("describe('calculator unit tests");
            expect(result.fullUpdatedContent).toContain("15, 20");
        });

        test("appends to existing test content without modifying source", () => {
            const existing = "// Header\ndescribe('base', () => {});";
            const result = generateFallbackUnitTests({
                framework: "vitest",
                sourceFile: "src/calc.js",
                baseName: "calc",
                uncoveredLines: [5],
                existingContent: existing
            });

            expect(result.fullUpdatedContent.startsWith(existing)).toBe(true);
            expect(result.fullUpdatedContent).toContain("describe('calc unit tests");
        });

        test("generates safe defaultExport identifier when sourceCode exports default", () => {
            const sourceCode = `export default { calculate(x) { return x + 1; } };`;
            const result = generateFallbackUnitTests({
                framework: "vitest",
                sourceFile: "src/main.ts",
                baseName: "main",
                sourceCode,
                existingContent: ""
            });

            expect(result.fullUpdatedContent).toContain("import defaultExport from '../src/main';");
            expect(result.fullUpdatedContent).toMatch(/const (target|fnRef): any = defaultExport;/);
            expect(result.fullUpdatedContent).not.toContain("const fnRef: any = default;");
            expect(result.fullUpdatedContent).not.toContain("let target = default;");
        });

        test("generates non-null req.body in Category D error handling tests for controllers", () => {
            const controllerSource = `
                export const checkout = async (req, res, next) => {
                    const { items, paymentIntentId, totalPaid } = req.body;
                    if (!items || items.length === 0) return res.status(400).json({ error: "Empty cart" });
                    const mapped = items.map(i => i.id);
                    return res.json({ success: true, count: mapped.length });
                };
            `;
            const result = generateFallbackUnitTests({
                framework: "jest",
                sourceFile: "src/controllers/cart.controller.js",
                baseName: "cart.controller",
                sourceCode: controllerSource,
                existingContent: ""
            });

            expect(result.fullUpdatedContent).toContain("[Category D: Error Handling]");
            expect(result.fullUpdatedContent).not.toContain("body: null");
            expect(result.fullUpdatedContent).toContain("body: {}");
            // Standard payload provides array for items
            expect(result.fullUpdatedContent).toContain('"items": [');
            expect(result.fullUpdatedContent).toContain('"quantity": 1');
        });

        test("extracts parameter names with default values from req.body, req.query, and req.params safely", () => {
            const controllerSource = `
                export const getProducts = async (req, res) => {
                    const { items = [], filter = 'all' } = req.body;
                    const { page = 1, limit = 20 } = req.query;
                    const { categoryId = '0' } = req.params;
                    return res.json({ items, page, limit, categoryId });
                };
            `;
            const result = generateFallbackUnitTests({
                framework: "jest",
                sourceFile: "src/controllers/product.controller.js",
                baseName: "product.controller",
                sourceCode: controllerSource,
                existingContent: ""
            });

            expect(result.fullUpdatedContent).toContain('"items": [');
            expect(result.fullUpdatedContent).toContain('"filter":');
            expect(result.fullUpdatedContent).toContain('"page":');
            expect(result.fullUpdatedContent).toContain('"limit":');
            expect(result.fullUpdatedContent).toContain('"categoryId":');
        });
    });

    describe("findAssociatedSourceFile", () => {
        test("finds source file from relative import in test file", () => {
            fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
            fs.mkdirSync(path.join(tmpDir, "tests"), { recursive: true });
            fs.writeFileSync(path.join(tmpDir, "src", "calculator.js"), "export const add = (a, b) => a + b;");
            fs.writeFileSync(path.join(tmpDir, "tests", "calc.test.js"), "import { add } from '../src/calculator.js';");

            const found = findAssociatedSourceFile(tmpDir, "tests/calc.test.js");
            expect(found).toBe("src/calculator.js");
        });

        test("finds source file by base name convention when in src/", () => {
            fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
            fs.mkdirSync(path.join(tmpDir, "tests"), { recursive: true });
            fs.writeFileSync(path.join(tmpDir, "src", "math.js"), "export const square = (x) => x * x;");
            fs.writeFileSync(path.join(tmpDir, "tests", "math.test.js"), "// test content");

            const found = findAssociatedSourceFile(tmpDir, "tests/math.test.js");
            expect(found).toBe("src/math.js");
        });

        test("returns null when no matching source file exists", () => {
            fs.mkdirSync(path.join(tmpDir, "tests"), { recursive: true });
            fs.writeFileSync(path.join(tmpDir, "tests", "unknown.test.js"), "// no import");

            const found = findAssociatedSourceFile(tmpDir, "tests/unknown.test.js");
            expect(found).toBeNull();
        });
    });

    describe("suggestUnitTestcases test file support", () => {
        test("does not reject test files with 400 error, proceeds to project lookup", async () => {
            mockProjectFindFirst.mockResolvedValueOnce(null);
            // When projectId does not exist, it throws 404 Project not found, proving it did not reject with 400
            await expect(suggestUnitTestcases({
                projectId: "proj-nonexistent",
                snapshotId: "snap-123",
                filePath: "tests/calculator.test.js",
                userId: "user-123"
            })).rejects.toThrow("Project not found");
        }, 15000);

        test("loads batch coverage candidates cleanly without ReferenceError when filePath is 'all'", async () => {
            const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "covai-batch-empty-"));
            try {
                mockProjectFindFirst.mockResolvedValue({
                    id: "proj-1",
                    ownerId: "user-123",
                    members: [],
                    snapshots: [
                        {
                            id: "snap-1",
                            projectId: "proj-1",
                            rootDir: emptyRoot,
                            supportedFrameworks: ["jest"],
                        },
                    ],
                });
                mockSnapshotFindFirst.mockResolvedValue({
                    id: "snap-1",
                    projectId: "proj-1",
                    rootDir: emptyRoot,
                    supportedFrameworks: ["jest"],
                });
                mockCoverageFileFindMany.mockResolvedValueOnce([
                    { filePath: "client/src/App.jsx", linesPct: 0, branchesPct: 0, funcsPct: 0, stmtsPct: 0 },
                ]);
                const res = await suggestUnitTestcases({
                    projectId: "proj-1",
                    snapshotId: "snap-1",
                    filePath: "all",
                    userId: "user-123",
                });
                expect(res.isBatch).toBe(true);
                expect(Array.isArray(res.suggestions)).toBe(true);
            } finally {
                mockProjectFindFirst.mockResolvedValue(null);
                mockSnapshotFindFirst.mockResolvedValue(null);
                fs.rmSync(emptyRoot, { recursive: true, force: true });
            }
        }, 15000);
    });

    describe("Vitest support in findExistingTestFile & fallback", () => {
        test("finds tests/vitest.test.js when framework is vitest", () => {
            fs.mkdirSync(path.join(tmpDir, "tests"), { recursive: true });
            fs.writeFileSync(path.join(tmpDir, "tests", "vitest.test.js"), "import { test } from 'vitest';");

            const result = findExistingTestFile(tmpDir, "src/calculator.js", "vitest");
            expect(result.found).toBe(true);
            expect(result.relativePath).toBe("tests/vitest.test.js");
        });

        test("defaults to tests/<base>.vitest.test.js when tests/<base>.test.js is used by jest", () => {
            fs.mkdirSync(path.join(tmpDir, "tests"), { recursive: true });
            fs.writeFileSync(path.join(tmpDir, "tests", "calc.test.js"), "// jest test");

            const result = findExistingTestFile(tmpDir, "src/calc.js", "vitest");
            expect(result.found).toBe(false);
            expect(result.relativePath).toBe("tests/calc.vitest.test.js");
        });

        test("generates Vitest ESM syntax with imports in fallback", () => {
            const result = generateFallbackUnitTests({
                framework: "vitest",
                sourceFile: "src/calculator.js",
                baseName: "calculator",
                uncoveredLines: [10],
                existingContent: "",
                sourceCode: "export function add(a, b) { return a + b; }"
            });

            expect(result.explanation).toContain("VITEST");
            expect(result.fullUpdatedContent).toContain("import { describe, test, expect } from 'vitest';");
            expect(result.fullUpdatedContent).toContain("import { add } from '../src/calculator';");
            expect(result.fullUpdatedContent).toContain("add should execute without error");
        });
    });

    describe("extractAstMetadata", () => {
        test("extracts exported symbols and unexported helpers from ESM source", () => {
            const code = `
                export function processPayment(amount) {
                    if (amount <= 0) throw new Error("Invalid amount");
                    return formatReceipt(amount);
                }
                function formatReceipt(val) {
                    return "Receipt: $" + val;
                }
            `;
            const result = extractAstMetadata(code);
            expect(result.exportedSymbols).toContain("processPayment");
            expect(result.exportedSymbols).not.toContain("formatReceipt");
            expect(result.unexportedFunctions).toContain("formatReceipt");
            expect(result.decisionPoints.length).toBeGreaterThanOrEqual(1);
            expect(result.decisionPoints.some(d => d.type === "if")).toBe(true);
            expect(result.decisionPoints.some(d => d.type === "throw")).toBe(true);
        });

        test("extracts exported symbols from CommonJS source", () => {
            const code = `
                function calculateBonus(salary) {
                    if (salary > 50000) return salary * 0.1;
                    return salary * 0.05;
                }
                module.exports = { calculateBonus };
            `;
            const result = extractAstMetadata(code);
            expect(result.exportedSymbols).toContain("calculateBonus");
            expect(result.decisionPoints.some(d => d.type === "if")).toBe(true);
        });
    });

    describe("findSourceOnDisk and empty AST resilience", () => {
        test("analyzeSourceAst returns complete metadata schema for empty string", () => {
            const ast = analyzeSourceAst("");
            expect(Array.isArray(ast.exportedSymbols)).toBe(true);
            expect(Array.isArray(ast.exportedSymbolNames)).toBe(true);
            expect(Array.isArray(ast.unexportedFunctions)).toBe(true);
            expect(ast.cyclomaticComplexity).toBe(1);
        });

        test("assembleUnitTestContext executes without throwing join error for empty sourceCode", () => {
            expect(() => {
                const ctx = assembleUnitTestContext({ sourceCode: "" });
                expect(ctx).toBeDefined();
                expect(ctx.engineeredPromptContext).toContain("Exported Public Symbols: All exported members");
            }).not.toThrow();
        });

        test("findSourceOnDisk resolves package-prefixed path when rootDir is subdirectory", () => {
            const subDir = path.join(tmpDir, "backend");
            const srcDir = path.join(subDir, "src", "config");
            fs.mkdirSync(srcDir, { recursive: true });
            fs.writeFileSync(path.join(srcDir, "index.js"), "module.exports = { appName: 'test' };");

            const res = findSourceOnDisk(subDir, "backend/src/config/index.js");
            expect(res.path).toBeDefined();
            expect(res.content).toContain("appName");
        });
    });
});


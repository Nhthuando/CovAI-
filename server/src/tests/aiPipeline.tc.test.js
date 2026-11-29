import { jest, describe, beforeEach, afterEach, test, expect } from "@jest/globals";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { validateSelectedAiModel, requestedAiModel } from "../utils/selectedAiModel.js";
import {
  parseAiResponse,
  validateOutputFormat,
  processAiSuggestions,
} from "../services/aiSuggestionParser.service.js";
import { buildFinalPrompt, buildPlaywrightPrompt } from "../services/aiPromptBuilder.service.js";
import { buildStandardUnitTestPrompt } from "../services/unitTestGenerator.service.js";
import { validateContextSize } from "../services/aiContextBuilder.service.js";
import { createAiJobBudget, withAiJobBudget } from "../services/aiJobBudget.service.js";
import { runGeminiRequest } from "../services/geminiRequestPolicy.service.js";
import { markModelExhausted } from "../services/gemini.service.js";
import { validateGeneratedTestCode } from "../validators/aiTestCode.validator.js";
import {
  getAiQuotas,
  resetAiQuotasEndpoint,
  updateAiQuotaLimitEndpoint,
} from "../controllers/aiQuotaSettings.controller.js";
import {
  suggestUnitTestcase,
  suggestUnitTestcaseAll,
  applySuggestion,
} from "../controllers/coverage.controller.js";

const mockRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((code) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((payload) => {
    res.body = payload;
    return res;
  });
  return res;
};

describe("AI Suggestions APIs & Pipeline Verification (TC_AIP_01 - TC_AIP_22)", () => {
  afterEach(() => {
    const dumpPath = path.resolve(process.cwd(), "failed_ai_json_dump.txt");
    if (fs.existsSync(dumpPath)) {
      try {
        fs.unlinkSync(dumpPath);
      } catch (_) {}
    }
  });

  test("TC_AIP_06: validateContextSize rejects payloads over 20 MB with HTTP 400", () => {
    const oversized = "x".repeat(20 * 1024 * 1024 + 1024);
    expect(() => validateContextSize(oversized)).toThrow(
      expect.objectContaining({
        statusCode: 400,
        message: expect.stringMatching(/Context size exceeds limit: .* > 20 MB/),
      }),
    );
  });

  test("TC_AIP_08: buildFinalPrompt includes coverage gaps, CFG, complexity, prioritization rules, and Jest/Vitest instructions", () => {
    const payload = {
      sourceCode: [{ path: "src/auth.js", content: "export function loginUser(u, p) { if (!u) return false; return true; }" }],
      testFiles: [{ path: "src/auth.test.js", content: "" }],
      complexity: [{ filePath: "src/auth.js", functionName: "loginUser", value: 12 }],
      cfg: [{ filePath: "src/auth.js", functionName: "loginUser", startLine: 1, endLine: 5, graphJson: { nodes: [], edges: [] } }],
      coverage: {
        summary: { linesPct: 40, branchesPct: 20, funcsPct: 0, stmtsPct: 40 },
        files: [{ filePath: "src/auth.js", linesPct: 40, branchesPct: 20, funcsPct: 0 }],
        functions: [{ filePath: "src/auth.js", functionName: "loginUser", startLine: 1, hit: 0 }],
      },
    };

    const fullJest = buildFinalPrompt(payload, { mode: "FULL", hasJest: true });
    expect(fullJest).toContain("### Source Code");
    expect(fullJest).toContain("### Coverage Metrics");
    expect(fullJest).toContain("#### Uncovered Functions");
    expect(fullJest).toContain("loginUser");
    expect(fullJest).toContain("### Cyclomatic Complexity");
    expect(fullJest).toContain("### Control Flow Graphs");
    expect(fullJest).toContain("### Recommendation Prioritization Rules");
    expect(fullJest).toContain("**Jest**");
    expect(fullJest).toContain('"suggestions"');
    expect(fullJest).toContain('"tests"');

    const skeletonVitest = buildFinalPrompt(payload, { mode: "SKELETON", selectedFramework: "vitest" });
    expect(skeletonVitest).toContain("**Vitest**");
    expect(skeletonVitest).toContain("skeletons");
  });

  test("TC_AIP_09: builds Prisma proxy-mock unit test prompt and strict Full-Stack Playwright prompt", () => {
    const prismaSource = `import { PrismaClient } from '@prisma/client';\nconst prisma = new PrismaClient();\nexport const listUsers = () => prisma.user.findMany();`;
    const commonArgs = {
      cleanSource: "src/services/user.service.js",
      testFileInfo: { found: false, suggestedFilePath: "src/tests/user.service.test.js" },
      cleanImportPath: "../services/user.service.js",
      coverageDetails: { linesPct: 0, branchesPct: 0, funcsPct: 0, uncoveredLines: [1, 2, 3], uncoveredFunctions: ["listUsers"] },
      sourceCode: prismaSource,
      unitTestContext: { dependencies: [], exports: ["listUsers"], patterns: [] },
    };
    const unitPromptJest = buildStandardUnitTestPrompt({ ...commonArgs, framework: "jest" });
    expect(unitPromptJest).toContain("CRITICAL DATABASE ISOLATION CONTRACT (PRISMA v7)");

    const unitPromptVitest = buildStandardUnitTestPrompt({ ...commonArgs, framework: "vitest" });
    expect(unitPromptVitest).toContain("CRITICAL DATABASE ISOLATION CONTRACT (PRISMA v7)");

    const pwPrompt = buildPlaywrightPrompt(
      { sourceCode: [{ path: "client/src/pages/Home.jsx", content: "export default function Home() { return <h1>Shop</h1>; }" }] },
      { executionMode: "full" },
    );
    expect(pwPrompt).toContain("NEVER mock APIs");
    expect(pwPrompt).toContain("page.reload()");
    expect(pwPrompt).toContain("NEVER use `page.waitForTimeout()`");
  });

  test("TC_AIP_10: normalizes Gemini model aliases and rejects unsupported models (400)", () => {
    expect(validateSelectedAiModel("gemini-2.0-flash")).toBe("gemini-3.8-flash");
    expect(validateSelectedAiModel("gemini-2.5-flash")).toBe("gemini-3.8-flash");
    expect(validateSelectedAiModel("gemini-3.5-flash")).toBe("gemini-3.5-flash-lite");
    expect(validateSelectedAiModel("gemini-3.1-flash-lite")).toBe("gemini-3.1-flash-lite");
    expect(() => validateSelectedAiModel("gpt-4o")).toThrow(
      expect.objectContaining({ statusCode: 400, message: "Select a supported Gemini model." }),
    );
    expect(requestedAiModel({ headers: { "x-covai-ai-model": "gemini-2.5-flash" } })).toBe("gemini-3.8-flash");
  });

  test("TC_AIP_11: retries transient 503 with backoff and fails fast on daily quota exhaustion", async () => {
    let attempts = 0;
    const retries = [];
    const ok = await runGeminiRequest(
      async () => {
        attempts++;
        if (attempts < 3) {
          const err = new Error("503 Service Unavailable");
          err.status = 503;
          throw err;
        }
        return "recovered";
      },
      {
        maxAttempts: 4,
        retryBaseDelayMs: 0,
        onRetry: (info) => retries.push(info),
      },
    );
    expect(ok).toBe("recovered");
    expect(attempts).toBe(3);
    expect(retries).toHaveLength(2);

    // Daily quota error must not retry
    let quotaAttempts = 0;
    const dailyErr = new Error("Quota exceeded for GenerateRequestsPerDayPerProjectPerModel");
    dailyErr.status = 429;
    await expect(
      runGeminiRequest(
        async () => {
          quotaAttempts++;
          throw dailyErr;
        },
        { maxAttempts: 4, retryBaseDelayMs: 0 },
      ),
    ).rejects.toThrow(/Quota exceeded/);
    expect(quotaAttempts).toBe(1);

    // markModelExhausted registers exhaustion without throwing
    expect(() =>
      markModelExhausted("gemini-3.5-flash-lite", dailyErr, { credentialId: "tc-aip-11-test" }),
    ).not.toThrow();
  });

  test("TC_AIP_12: enforces per-job AI request budget (422) and abort signal (409)", async () => {
    const controller = new AbortController();
    const budget = createAiJobBudget({ maxRequests: 6, signal: controller.signal });

    await withAiJobBudget(budget, async () => {
      for (let i = 0; i < 6; i++) {
        await budget.beforeRequest();
        await budget.record({ promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 });
      }
      const snap = budget.snapshot();
      expect(snap).toMatchObject({
        requests: 6,
        reportedRequests: 6,
        promptTokens: 600,
        outputTokens: 300,
        totalTokens: 900,
      });

      await expect(budget.beforeRequest()).rejects.toMatchObject({
        statusCode: 422,
        code: "AI_JOB_BUDGET_EXCEEDED",
        message: "AI request budget reached. No further AI requests were sent.",
      });
    });

    const abortedController = new AbortController();
    abortedController.abort();
    const abortedBudget = createAiJobBudget({ maxRequests: 6, signal: abortedController.signal });
    await expect(abortedBudget.beforeRequest()).rejects.toMatchObject({
      statusCode: 409,
      message: "AI improvement canceled",
    });
  });

  test("TC_AIP_14: aiQuotaSettings controller handles GET, PATCH limit validation (400/200), and POST reset", async () => {
    const getRes = mockRes();
    await getAiQuotas({}, getRes);
    expect(getRes.statusCode).toBe(200);
    expect(getRes.body.success).toBe(true);
    expect(Array.isArray(getRes.body.data.channels)).toBe(true);

    const badLimitRes = mockRes();
    await updateAiQuotaLimitEndpoint({ body: { channelId: "UNIT_TEST", quotaLimit: 500 } }, badLimitRes);
    expect(badLimitRes.statusCode).toBe(400);
    expect(badLimitRes.body.message).toBe("quotaLimit must be a number between 10,000 and 100,000,000 tokens.");

    const okLimitRes = mockRes();
    await updateAiQuotaLimitEndpoint({ body: { channelId: "UNIT_TEST", quotaLimit: 100000 } }, okLimitRes);
    expect(okLimitRes.statusCode).toBe(200);
    expect(okLimitRes.body.data.channels.find((c) => c.channelId === "UNIT_TEST").quotaLimit).toBe(100000);

    const resetRes = mockRes();
    await resetAiQuotasEndpoint({ body: { channelId: "UNIT_TEST" } }, resetRes);
    expect(resetRes.statusCode).toBe(200);
    expect(resetRes.body.success).toBe(true);
  });

  test("TC_AIP_15: parseAiResponse parses fenced JSON, repairs truncated JSON, and rejects unparseable input", () => {
    const fenced = '```json\n{"suggestions":[],"tests":[]}\n```';
    expect(parseAiResponse(fenced)).toEqual({ suggestions: [], tests: [] });

    const truncated = '```json\n{"suggestions":[{"filePath":"a.js","functionName":"fn","priority":"HIGH","message":"add test",}]}';
    const repaired = parseAiResponse(truncated);
    expect(repaired.suggestions).toHaveLength(1);
    expect(repaired.suggestions[0].functionName).toBe("fn");

    // Plain prose repaired as a JSON string fails validateOutputFormat(400),
    // while syntactically unrepairable input throws ServiceError(500)
    const proseParsed = parseAiResponse("This is plain prose with no JSON structure");
    expect(() => validateOutputFormat(proseParsed)).toThrow(
      expect.objectContaining({ statusCode: 400 }),
    );
    expect(() => parseAiResponse("{{{:::]]")).toThrow(
      expect.objectContaining({ statusCode: 500, message: "Failed to parse AI response as JSON" }),
    );
  });

  test("TC_AIP_16: processAiSuggestions trims fields, normalizes priority & test modes, skips invalid items, and supports legacy array format", () => {
    const rawJson = JSON.stringify({
      suggestions: [
        { filePath: " a.js ", functionName: " fn ", priority: "high", message: " msg " },
        { filePath: "b.js", functionName: "f2", priority: "URGENT", message: "m2" },
        { filePath: "bad.js" },
      ],
      tests: [
        { filePath: "a.test.js", mode: "UNKNOWN", content: "test()" },
        { filePath: "b.test.js", mode: "SKELETON", content: "it.todo('x')" },
      ],
    });

    const out = processAiSuggestions(rawJson, "proj-1", "snap-1");
    expect(out.suggestions).toEqual([
      { projectId: "proj-1", snapshotId: "snap-1", filePath: "a.js", functionName: "fn", priority: "HIGH", message: "msg" },
      { projectId: "proj-1", snapshotId: "snap-1", filePath: "b.js", functionName: "f2", priority: "LOW", message: "m2" },
    ]);
    expect(out.tests).toEqual([
      { projectId: "proj-1", snapshotId: "snap-1", filePath: "a.test.js", mode: "FULL", content: "test()" },
      { projectId: "proj-1", snapshotId: "snap-1", filePath: "b.test.js", mode: "SKELETON", content: "it.todo('x')" },
    ]);

    // Legacy array compatibility
    const legacy = processAiSuggestions(
      JSON.stringify([{ filePath: "c.js", functionName: "cFn", priority: "medium", message: "check" }]),
      "proj-1",
      "snap-1",
    );
    expect(legacy.suggestions).toHaveLength(1);
    expect(legacy.suggestions[0].priority).toBe("MEDIUM");

    expect(() => validateOutputFormat("not-an-object")).toThrow(
      expect.objectContaining({ statusCode: 400 }),
    );
  });

  test("TC_AIP_19 (AST): validateGeneratedTestCode blocks eval and process.exit", () => {
    expect(() => validateGeneratedTestCode("eval('1+1');")).toThrow(
      expect.objectContaining({ statusCode: 422 }),
    );
    expect(() => validateGeneratedTestCode("process.exit(1);")).toThrow(
      expect.objectContaining({ statusCode: 422 }),
    );
  });

  test("TC_AIP_20/21/22 (Controller guards): rejects invalid validationMode, invalid filePaths, and invalid requestId", async () => {
    const res20 = mockRes();
    await suggestUnitTestcase(
      { user: { id: "u1" }, params: { snapshotId: "s1" }, body: { filePath: "src/a.js", validationMode: "turbo" } },
      res20,
    );
    expect(res20.statusCode).toBe(400);
    expect(res20.body.message).toBe("Invalid suggestion validation mode.");

    const res21Empty = mockRes();
    await suggestUnitTestcaseAll(
      { user: { id: "u1" }, params: { snapshotId: "s1" }, body: { filePaths: [""] } },
      res21Empty,
    );
    expect(res21Empty.statusCode).toBe(400);
    expect(res21Empty.body.message).toBe("Invalid suggestion file list or validation mode.");

    const res21TooMany = mockRes();
    const overLimit = Array.from({ length: 2001 }, (_, i) => `src/f${i}.js`);
    await suggestUnitTestcaseAll(
      { user: { id: "u1" }, params: { snapshotId: "s1" }, body: { filePaths: overLimit } },
      res21TooMany,
    );
    expect(res21TooMany.statusCode).toBe(400);
    expect(res21TooMany.body.message).toBe("Invalid suggestion file list or validation mode.");

    const res22 = mockRes();
    await applySuggestion(
      { user: { id: "u1" }, params: { snapshotId: "s1" }, body: { requestId: "bad", suggestion: {} } },
      res22,
    );
    expect(res22.statusCode).toBe(400);
    expect(res22.body.message).toBe("Invalid request ID");
  });
});

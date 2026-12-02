import { afterAll, afterEach, beforeEach, expect, jest, test } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { disconnectDb } from "../../helpers/db.mjs";
import { withProject } from "../../helpers/project-fixtures.mjs";
import { mockGemini, withWorkspace } from "../../helpers/sprint3-jest.mjs";

const models = [];
const generateContent = jest.fn();
jest.unstable_mockModule("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel({ model }) {
      return {
        generateContent: (...args) => {
          models.push(model);
          return generateContent(...args);
        },
      };
    }
  },
}));
const { generateTextWithTelemetry } = await import("../../../server/src/services/gemini.service.js");
mockGemini();
const { geminiConfiguration, GEMINI_FEATURES } = await import("../../../server/src/services/geminiRouting.service.js");
const { runGeminiRequest } = await import("../../../server/src/services/geminiRequestPolicy.service.js");
const { buildAiPayload, loadSourceCode, clearSourceCodeCache, validateContextSize } =
  await import("../../../server/src/services/aiContextBuilder.service.js");
const { buildFinalPrompt, includeSourceCode } = await import("../../../server/src/services/aiPromptBuilder.service.js");
const { assembleUnitTestContext } = await import("../../../server/src/services/unitTestContextEngineering.service.js");
const { focusTestContext } = await import("../../../server/src/services/systemTestPromptBudget.service.js");
const { readChatSource } = await import("../../../server/src/services/chatWorkspaceContext.service.js");

const keys = [
  "GEMINI_REQUIRE_DEDICATED_KEYS", "GEMINI_API_KEY", "GEMINI_MODEL",
  ...Object.values(GEMINI_FEATURES).flatMap(({ key, model }) => [key, model]),
];
let saved;
beforeEach(() => {
  saved = new Map(keys.map((key) => [key, process.env[key]]));
  process.env.GEMINI_REQUIRE_DEDICATED_KEYS = "true";
  process.env.GEMINI_API_KEY = "fixture-general";
  process.env.GEMINI_MODEL = "gemini-3.5-flash-lite";
  generateContent.mockReset().mockResolvedValue({ response: { text: () => "ok" } });
  models.length = 0;
});
afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  clearSourceCodeCache();
  jest.useRealTimers();
});
afterAll(disconnectDb);

test("TC_GEM_01 requires a dedicated chatbox key", () => {
  delete process.env.GEMINI_CHATBOX_API_KEY;
  try {
    geminiConfiguration("chatbox", { required: true });
  } catch (error) {
    expect(error).toMatchObject({
      name: "ServiceError",
      statusCode: 503,
      code: "AI_KEY_NOT_CONFIGURED",
      message: "GEMINI_CHATBOX_API_KEY is not configured for chatbox",
    });
    return;
  }
  throw new Error("Expected missing chatbox key to be rejected");
});

test("TC_GEM_02 reports normalized provider model IDs", async () => {
  const resolved = [];
  for (const model of ["gemini-2.5-flash", "gemini-1.5-pro", "gemini-nonexistent-99"]) {
    resolved.push((await generateTextWithTelemetry("Hello", model)).telemetry.model);
  }
  expect(resolved).toEqual(["gemini-3.8-flash", "gemini-3.8-flash", "gemini-3.5-flash-lite"]);
});

test("TC_GEM_03 reports provider token usage", async () => {
  generateContent.mockResolvedValue({ response: {
    text: () => "OK",
    usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 2, totalTokenCount: 10 },
  } });
  const { telemetry } = await generateTextWithTelemetry("Reply OK");
  expect(telemetry.tokens).toEqual({ prompt: 8, completion: 2, total: 10 });
});

test("TC_GEM_04 attempts a daily quota failure once", async () => {
  const error = Object.assign(new Error("429 GenerateRequestsPerDay"), { status: 429 });
  const request = jest.fn().mockRejectedValue(error);
  await runGeminiRequest(request, { maxAttempts: 3 }).catch(() => {});
  expect(request).toHaveBeenCalledTimes(1);
});

test("TC_GEM_05 retries overloads before falling back to the second eligible model", async () => {
  for (const { key } of Object.values(GEMINI_FEATURES)) process.env[key] = "fixture-dedicated";
  const overload = Object.assign(new Error("503 Service Unavailable: high demand"), { status: 503 });
  generateContent.mockRejectedValueOnce(overload).mockRejectedValueOnce(overload);
  await generateTextWithTelemetry("prompt", { maxAttempts: 2, retryBaseDelayMs: 0 });
  expect(models).toEqual(["gemini-3.5-flash-lite", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"]);
});

test("TC_GEM_06 rejects a pending request at its timeout", async () => {
  jest.useFakeTimers();
  const result = runGeminiRequest(jest.fn(() => new Promise(() => {})), {
    requestTimeoutMs: 150, totalTimeoutMs: 250, maxAttempts: 1,
  });
  const assertion = expect(result).rejects.toMatchObject({
    code: "AI_REQUEST_TIMEOUT", message: "Gemini request timed out",
  });
  await jest.advanceTimersByTimeAsync(150);
  await assertion;
});

test("TC_GEM_07 returns empty text for the SDK safety response", async () => {
  generateContent.mockResolvedValue({ response: { text: () => { throw new Error("SAFETY"); } } });
  await expect(generateTextWithTelemetry("Hello")).resolves.toMatchObject({ text: "" });
});

test("TC_GEM_08 reuses context built for the same snapshot", () =>
  withProject("gem08", {
    "package.json": '{"name":"qa-context","version":"1.0.0"}',
    "src/calc.js": "export const tax = 2",
  }, async ({ snapshot }) => {
    const first = await buildAiPayload(snapshot.id, false);
    const second = await buildAiPayload(snapshot.id, false);
    expect([first.cached, second.cached]).toEqual([false, true]);
  }), 240_000);

test("TC_GEM_09 uses the selected Vitest framework in the prompt", () => {
  const prompt = buildFinalPrompt({
    sourceCode: [], coverage: {}, complexity: [], cfg: [], testFiles: [],
    selectedTestingFramework: "vitest",
  }, { hasJest: true });
  expect(prompt).toContain("using the **Vitest** framework");
});

test("TC_GEM_10 names both public symbols in the engineered prompt context", () => {
  const { engineeredPromptContext } = assembleUnitTestContext({
    sourceCode: "export function calcTotal(x) { return x + 1; }\nexport function unusedDiscount(x) { return x - 1; }",
    framework: "jest",
  });
  expect(engineeredPromptContext).toContain("Exported Public Symbols: calcTotal, unusedDiscount");
});

test("TC_GEM_11 keeps the referenced source and its dependency in order", () => {
  const sourceCode = [
    { path: "large.js", content: "x".repeat(3000) },
    { path: "src/calc.js", content: "import { tax } from './utils/tax';" },
    { path: "src/utils/tax.js", content: "export const tax = 2" },
  ];
  const result = focusTestContext({ sourceCode }, JSON.stringify({ references: ["src/calc.js"] }), 2000);
  expect(result.sourceCode.map(({ path }) => path)).toEqual(["src/calc.js", "src/utils/tax.js"]);
});

test("TC_GEM_12 accepts 20 MiB and rejects one additional byte", () => {
  expect(validateContextSize(JSON.stringify("a".repeat(20_971_518)))).toBe(true);
  try {
    validateContextSize(JSON.stringify("a".repeat(20_971_519)));
  } catch (error) {
    expect(error).toMatchObject({ statusCode: 400, message: "Context size exceeds limit: 20.00 MB > 20 MB" });
    return;
  }
  throw new Error("Expected the oversized context to be rejected");
});

test("TC_GEM_13 renders the message for an empty source list", () => {
  expect(includeSourceCode([])).toBe("No source code available.");
});

test("TC_GEM_14 keeps only the source file at the size limit", () =>
  withWorkspace({
    "src/limit.js": "x".repeat(512_000),
    "src/over.js": "x".repeat(512_001),
    "src/bundle.min.js": "let n=1",
    "src/logo.png": Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGioAAAAASUVORK5CYII=", "base64"),
  }, async (root) => {
    const files = await loadSourceCode(randomUUID(), root);
    expect(new Set(files.map(({ path }) => path))).toEqual(new Set(["src/limit.js"]));
  }));

test("TC_GEM_16 excludes credential files from chat source", () =>
  withWorkspace({ ".env": "FIXTURE=1", ".ssh/id_rsa": "fixture", "credentials.json": "{}" }, async (rootDir) => {
    for (const path of [".env", ".ssh/id_rsa", "credentials.json"]) {
      await expect(readChatSource({ rootDir }, path)).resolves.toMatchObject({
        status: "excluded", reason: "Credential file excluded from AI context.",
      });
    }
  }));

test("TC_GEM_19 renders the literal fence inside a source comment", () => {
  const marker = "```";
  expect(includeSourceCode([{ path: "src/format.js", content: "// " + marker }]))
    .toContain(marker + "javascript\n// " + marker + "\n" + marker);
});

test("TC_GEM_20 retries a transient rate limit", async () => {
  jest.useFakeTimers();
  const request = jest.fn()
    .mockRejectedValueOnce(Object.assign(new Error("429 rate limit"), { status: 429 }))
    .mockResolvedValueOnce("ok");
  const assertion = expect(runGeminiRequest(request, { maxAttempts: 2 })).resolves.toBe("ok");
  await jest.runAllTimersAsync();
  await assertion;
});

import { afterAll, expect, jest, test } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { withProject } from "../../helpers/project-fixtures.mjs";
import { mockGemini, withWorkspace } from "../../helpers/sprint3-jest.mjs";

const generateText = jest.fn();
jest.unstable_mockModule("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    constructor() { throw new Error("The AI suggestion test must use its Gemini service fixture"); }
  },
}));
mockGemini(generateText);
const { buildAiPayload, loadSourceCode, validateContextSize, clearSourceCodeCache } =
  await import("../../../server/src/services/aiContextBuilder.service.js");
const { buildFinalPrompt } = await import("../../../server/src/services/aiPromptBuilder.service.js");
const { validateSelectedAiModel } = await import("../../../server/src/utils/selectedAiModel.js");
const { runGeminiRequest } = await import("../../../server/src/services/geminiRequestPolicy.service.js");
const { parseAiResponse, processAiSuggestions } =
  await import("../../../server/src/services/aiSuggestionParser.service.js");
const { processAiSuggestJob } = await import("../../../server/src/services/aiSuggestJob.service.js");

afterAll(disconnectDb);
const recommendation = { filePath: "src/auth.js", functionName: "loginUser", message: "Add a login test" };

test("TC_AIP_05 loads only source at or below the file size limit", () =>
  withWorkspace({ "src/at-limit.js": "x".repeat(512_000), "src/over-limit.js": "x".repeat(512_001) }, async (root) => {
    const snapshotId = randomUUID();
    try {
      const sources = await loadSourceCode(snapshotId, root);
      expect(sources.map(({ path }) => path)).toEqual(["src/at-limit.js"]);
    } finally {
      clearSourceCodeCache(snapshotId);
    }
  }));

test("TC_AIP_06 rejects a serialized context one byte over 20 MiB", () => {
  const context = (size) => JSON.stringify("x".repeat(size - 2));
  expect(() => validateContextSize(context(20_971_520))).not.toThrow();
  expect(() => validateContextSize(context(20_971_521))).toThrow(expect.objectContaining({
    name: "ServiceError", statusCode: 400, message: "Context size exceeds limit: 20.00 MB > 20 MB",
  }));
});

test("TC_AIP_07 reports a cached payload for a matching snapshot", async () => {
  const db = await getDb();
  const snapshot = jest.spyOn(db.projectSnapshot, "findUnique").mockResolvedValue({ selectedTestingFramework: "jest" });
  const cache = jest.spyOn(db.aiContextCache, "findUnique").mockResolvedValue({
    payloadJson: '{"snapshotId":"snap_ai","sourceCode":[]}',
  });
  try {
    const result = await buildAiPayload("snap_ai", false);
    expect(result.cached).toBe(true);
  } finally {
    cache.mockRestore();
    snapshot.mockRestore();
  }
});

test("TC_AIP_08 includes the combined complexity and coverage prioritization rule", () => {
  expect(buildFinalPrompt({}, { mode: "FULL", hasJest: true })).toContain(
    "high cyclomatic complexity (e.g., score > 10) AND low test coverage (e.g., < 50%)",
  );
});

test("TC_AIP_09 normalizes legacy model names to the expected model IDs", () => {
  expect(["gemini-2.0-flash", "gemini-2.5-flash", "gemini-3.5-flash", "gemini-3.1-flash-lite"]
    .map((model) => validateSelectedAiModel(model)))
    .toEqual(["gemini-3.8-flash", "gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"]);
});

test("TC_AIP_10 retries two transient provider failures", async () => {
  jest.useFakeTimers();
  try {
    const unavailable = Object.assign(new Error("Service Unavailable"), { status: 503 });
    const request = jest.fn().mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable).mockResolvedValueOnce("ok");
    const assertion = expect(runGeminiRequest(request, { maxAttempts: 3, retryBaseDelayMs: 100 })).resolves.toBe("ok");
    await jest.runAllTimersAsync();
    await assertion;
  } finally {
    jest.useRealTimers();
  }
});

test("TC_AIP_11 parses both complete and truncated fenced JSON", () => {
  const marker = "```";
  for (const response of [
    marker + 'json\n{"suggestions":[],"tests":[]}\n' + marker,
    marker + 'json\n{"suggestions":[],"tests":[]',
  ]) {
    expect(parseAiResponse(response)).toEqual({ suggestions: [], tests: [] });
  }
});

test("TC_AIP_12 normalizes valid priorities and defaults unknown or omitted priorities", () => {
  const priorities = [" high ", "medium", "URGENT", undefined].map((priority) => {
    const { suggestions } = processAiSuggestions(
      JSON.stringify([{ ...recommendation, priority }]), "project_ai", "snap_ai",
    );
    return suggestions[0].priority;
  });
  expect(priorities).toEqual(["HIGH", "MEDIUM", "LOW", "LOW"]);
});

test("TC_AIP_13 replaces only the target snapshot's saved suggestions", () =>
  withProject("aip13", {
    "package.json": '{"name":"qa-ai-suggest-job","version":"1.0.0"}',
    "src/auth.js": "export function loginUser() { return true; }",
  }, async ({ project, snapshot, user }) => {
    const db = await getDb();
    const other = await db.projectSnapshot.create({ data: {
      projectId: project.id, source: "ZIP", storagePath: "qa-unmaterialized-" + randomUUID(),
    } });
    const base = { ...recommendation, priority: "HIGH", projectId: project.id };
    await db.aiSuggestion.createMany({ data: [
      { ...base, snapshotId: snapshot.id, message: "Old login test" },
      { ...base, snapshotId: other.id, message: "Keep this" },
    ] });
    const job = await db.job.create({ data: {
      projectId: project.id, snapshotId: snapshot.id, userId: user.userId, type: "AI_SUGGEST",
    } });
    generateText.mockResolvedValueOnce(JSON.stringify({
      suggestions: [{ ...recommendation, priority: "HIGH", message: "Add login test" }], tests: [],
    }));
    await processAiSuggestJob(job.id);
    const rows = await db.aiSuggestion.findMany({
      where: { projectId: project.id }, select: { snapshotId: true, message: true },
    });
    expect(rows.map(({ snapshotId, message }) => JSON.stringify([snapshotId, message])).sort()).toEqual([
      JSON.stringify([snapshot.id, "Add login test"]),
      JSON.stringify([other.id, "Keep this"]),
    ].sort());
  }), 240_000);

import { jest, describe, beforeEach, test, expect } from "@jest/globals";

const prismaMock = {
  project: { findUnique: jest.fn(), findFirst: jest.fn() },
  projectSnapshot: { findFirst: jest.fn() },
  projectOperation: { findUnique: jest.fn() },
  aiSuggestion: { deleteMany: jest.fn(), createMany: jest.fn() },
  aiTest: { deleteMany: jest.fn(), createMany: jest.fn() },
};

const getJobById = jest.fn();
const addJobLog = jest.fn().mockResolvedValue({});
const updateJobStatus = jest.fn().mockResolvedValue({});
const buildAiPayload = jest.fn();
const generateText = jest.fn();
const resolveProjectAccess = jest.fn().mockResolvedValue({ project: { workspaceRevision: 1 } });

await jest.unstable_mockModule("../config/prisma.js", () => ({ default: prismaMock }));
await jest.unstable_mockModule("../services/job.service.js", () => ({
  getJobById,
  addJobLog,
}));
await jest.unstable_mockModule("../services/jobUpdate.service.js", () => ({
  updateJobStatus,
}));
await jest.unstable_mockModule("../services/aiContextBuilder.service.js", () => ({
  buildAiPayload,
}));
await jest.unstable_mockModule("../services/gemini.service.js", () => ({
  generateText,
}));
await jest.unstable_mockModule("../services/geminiRouting.service.js", () => ({
  withGeminiFeature: (_feature, fn) => fn(),
}));
await jest.unstable_mockModule("../services/projectAccess.service.js", () => ({
  resolveProjectAccess,
}));
await jest.unstable_mockModule("../services/projectOperationWorkspace.service.js", () => ({
  currentProjectOperation: () => ({ jobId: "job-ai-1", preparedPublications: true }),
  stagePreparedPublication: async (fn) => fn(prismaMock),
  assertProjectOperationActive: async () => {},
}));
await jest.unstable_mockModule("../services/projectWorkspacePreparation.service.js", () => ({
  withPreparedProjectWorkspace: async (_opts, fn) => fn(),
}));

const { processAiSuggestJob } = await import("../services/aiSuggestJob.service.js");

describe("TC_AIP_17: processAiSuggestJob End-to-End Pipeline", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    getJobById.mockResolvedValue({
      id: "job-ai-1",
      projectId: "proj-1",
      snapshotId: "snap-1",
      userId: "user-1",
      payloadJson: JSON.stringify({ model: "gemini-3.5-flash-lite" }),
    });
    prismaMock.project.findUnique.mockResolvedValue({ hasJest: true });
    buildAiPayload.mockResolvedValue({
      payload: {
        sourceCode: [{ path: "src/auth.js", content: "export const login = () => true;" }],
        testFiles: [],
        complexity: [],
        cfg: [],
        coverage: {},
      },
    });
  });

  test("updates progress 5->30->40->80->100 (SUCCESS) and atomically replaces AiSuggestion and AiTest rows", async () => {
    generateText.mockResolvedValue(
      JSON.stringify({
        suggestions: [
          { filePath: "src/auth.js", functionName: "login", priority: "HIGH", message: "Cover error path" },
          { filePath: "src/auth.js", functionName: "logout", priority: "LOW", message: "Add smoke test" },
        ],
        tests: [
          { filePath: "src/auth.test.js", mode: "FULL", content: "test('login', () => expect(true).toBe(true));" },
        ],
      }),
    );

    const res = await processAiSuggestJob("job-ai-1");
    expect(res).toEqual({ success: true, count: 2 });

    const progresses = updateJobStatus.mock.calls.map(([arg]) => arg.progress).filter((p) => p !== undefined);
    expect(progresses).toEqual([5, 30, 40, 80, 100]);
    expect(updateJobStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({ jobId: "job-ai-1", status: "SUCCESS", progress: 100 }),
      expect.anything(),
    );

    expect(prismaMock.aiSuggestion.deleteMany).toHaveBeenCalledWith({ where: { snapshotId: "snap-1" } });
    expect(prismaMock.aiTest.deleteMany).toHaveBeenCalledWith({ where: { snapshotId: "snap-1" } });
    expect(prismaMock.aiSuggestion.createMany).toHaveBeenCalledWith({
      data: expect.arrayContaining([
        expect.objectContaining({ functionName: "login", priority: "HIGH" }),
        expect.objectContaining({ functionName: "logout", priority: "LOW" }),
      ]),
    });
    expect(prismaMock.aiTest.createMany).toHaveBeenCalledWith({
      data: expect.arrayContaining([expect.objectContaining({ filePath: "src/auth.test.js", mode: "FULL" })]),
    });
  });

  test("logs ERROR and marks job FAILED when Gemini returns empty response", async () => {
    generateText.mockResolvedValue("");

    await expect(processAiSuggestJob("job-ai-1")).rejects.toThrow("Gemini returned an empty response.");
    expect(addJobLog).toHaveBeenCalledWith(
      "job-ai-1",
      "ERROR",
      "Pipeline Error: Gemini returned an empty response.",
    );
    expect(updateJobStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({
        jobId: "job-ai-1",
        status: "FAILED",
        errorMessage: "Gemini returned an empty response.",
      }),
      expect.anything(),
    );
  });
});

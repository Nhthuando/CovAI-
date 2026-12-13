import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const mockProjectFindMany = jest.fn();

await jest.unstable_mockModule("../config/prisma.js", () => ({
  default: {
    project: {
      findMany: mockProjectFindMany,
      updateMany: jest.fn(async () => ({})),
    },
  },
}));
await jest.unstable_mockModule("../services/queue.service.js", () => ({
  QUEUE_NAME: "covai-jobs-test",
  isJobActivelyExecuting: jest.fn(() => false),
  jobQueue: {},
  getSystemEvidenceRedis: jest.fn(() => null),
  flowProducer: {},
  executeJobDirectly: jest.fn(async () => {}),
  getQueueRuntimeTelemetry: jest.fn(() => ({})),
  addJobToQueue: jest.fn(async () => {}),
  ensureQueuedJobDelivery: jest.fn(async () => {}),
  removeQueuedJob: jest.fn(async () => {}),
  waitForJobDeliveryToFinish: jest.fn(async () => {}),
  addSupertestCoveragePipeline: jest.fn(async () => {}),
}));
await jest.unstable_mockModule("../config/firebase.js", () => ({
  getBucket: jest.fn(),
}));

const { listProjects } = await import("../services/project.service.js");
const { default: projectController } = await import("../controllers/project.controller.js");

function makeRes() {
  return {
    statusCode: 200,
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
}

describe("Task 5: listProjects returns ownerId & accurate isOwner flag", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("includes ownerId in listProjects select and sets isOwner accurately in controller response", async () => {
    const now = new Date();
    mockProjectFindMany.mockResolvedValueOnce([
      {
        id: "proj-owned",
        ownerId: "user-A",
        name: "my-app",
        description: null,
        repoUrl: "https://github.com/userA/my-app",
        defaultBranch: "main",
        rootDir: null,
        jestConfigPath: null,
        storageBasePath: null,
        activeSnapshotId: null,
        lifecycleStatus: "NOT_STARTED",
        lifecycleUpdatedAt: now,
        isPinned: false,
        createdAt: now,
        updatedAt: now,
        snapshots: [],
        _count: { snapshots: 0, aiTests: 0, aiSuggestions: 0 },
      },
      {
        id: "proj-invited",
        ownerId: "user-B",
        name: "my-app",
        description: null,
        repoUrl: "https://github.com/ownerB/my-app",
        defaultBranch: "main",
        rootDir: null,
        jestConfigPath: null,
        storageBasePath: null,
        activeSnapshotId: null,
        lifecycleStatus: "NOT_STARTED",
        lifecycleUpdatedAt: now,
        isPinned: false,
        createdAt: now,
        updatedAt: now,
        snapshots: [],
        _count: { snapshots: 0, aiTests: 0, aiSuggestions: 0 },
      },
    ]);

    const serviceRows = await listProjects("user-A");
    expect(mockProjectFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ ownerId: true }),
      }),
    );
    expect(serviceRows).toHaveLength(2);

    mockProjectFindMany.mockResolvedValueOnce(serviceRows);
    const req = { user: { id: "user-A" } };
    const res = makeRes();
    await projectController.listProjects(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.projects).toEqual([
      expect.objectContaining({
        id: "proj-owned",
        ownerId: "user-A",
        isOwner: true,
        name: "my-app",
      }),
      expect.objectContaining({
        id: "proj-invited",
        ownerId: "user-B",
        isOwner: false,
        name: "my-app",
      }),
    ]);
  });
});

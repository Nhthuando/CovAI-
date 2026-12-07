import { jest } from "@jest/globals";
import express from "express";
import cookieParser from "cookie-parser";
import jwt from "jsonwebtoken";
import request from "supertest";
import { createAuthTestDatabase } from "./helpers/authTestDatabase.js";

jest.setTimeout(30000);
const testDb = await createAuthTestDatabase();

jest.unstable_mockModule("../config/prisma.js", () => ({
  default: testDb.db,
}));

let fileRoutes;
let AUTH_PROVIDERS;

try {
  ({ default: fileRoutes } = await import("../routes/file.routes.js"));
  ({ AUTH_PROVIDERS } = await import("../../../shared/versionControlMode.js"));
} catch (error) {
  await testDb.close().catch(() => {});
  throw error;
}

function makeJwt(user) {
  return jwt.sign(
    {
      userId: user.id,
      userEmail: user.email,
      userName: user.name,
      authProvider: AUTH_PROVIDERS.EMAIL,
    },
    process.env.JWT_SECRET,
    { expiresIn: "15m" },
  );
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api/files", fileRoutes);
  return app;
}

describe("POST /api/files/ai-test-results HTTP RBAC & error shape (TC_AIG_15)", () => {
  let app;
  let owner;
  let editor;
  let viewer;
  let project;
  let snapshot;

  beforeAll(() => {
    process.env.JWT_SECRET =
      process.env.JWT_SECRET || "ai-test-results-endpoint-test-secret-32c";
    app = buildApp();
  });

  beforeEach(async () => {
    await testDb.db.project.updateMany({
      data: { activeSnapshotId: null, activeVcsBranchId: null },
    });
    await testDb.db.aiTestResult.deleteMany({});
    await testDb.db.aiTest.deleteMany({});
    await testDb.db.projectMember.deleteMany({});
    await testDb.db.projectSnapshot.updateMany({
      data: { parentSnapshotId: null, restoredFromSnapshotId: null, vcsBranchId: null },
    });
    await testDb.db.projectSnapshot.deleteMany({});
    await testDb.db.project.deleteMany({});
    await testDb.resetAuthTables();

    owner = await testDb.db.user.create({
      data: {
        name: "Project Owner",
        email: "owner.aig15@covai.test",
        passwordHash: "hash",
      },
    });
    editor = await testDb.db.user.create({
      data: {
        name: "Project Editor",
        email: "editor.aig15@covai.test",
        passwordHash: "hash",
      },
    });
    viewer = await testDb.db.user.create({
      data: {
        name: "Project Viewer",
        email: "viewer.aig15@covai.test",
        passwordHash: "hash",
      },
    });

    project = await testDb.db.project.create({
      data: {
        ownerId: owner.id,
        name: "ai-test-rbac-app",
        defaultBranch: "main",
        members: {
          create: [
            { userId: owner.id, role: "OWNER" },
            { userId: editor.id, role: "EDITOR" },
            { userId: viewer.id, role: "VIEWER" },
          ],
        },
      },
    });

    snapshot = await testDb.db.projectSnapshot.create({
      data: {
        id: "snap-aig-15",
        projectId: project.id,
        source: "ZIP",
        storagePath: "/tmp/snap-aig-15",
      },
    });

    await testDb.db.aiTest.create({
      data: {
        id: "ai-test-1",
        projectId: project.id,
        snapshotId: snapshot.id,
        filePath: "tests/integration/sample.test.js",
        mode: "FULL",
        content: "test('ok', () => {});",
      },
    });
  });

  afterAll(async () => {
    await testDb.close();
  });

  it("TC_AIG_15: returns HTTP 403 with body.error equal to 'Your role does not allow this action' for VIEWER", async () => {
    const res = await request(app)
      .post("/api/files/ai-test-results")
      .set("Authorization", `Bearer ${makeJwt(viewer)}`)
      .send({ aiTestId: "ai-test-1", status: "PASS" });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Your role does not allow this action");
  });

  it("also returns HTTP 403 with body.error when projectId is explicitly included for VIEWER", async () => {
    const res = await request(app)
      .post("/api/files/ai-test-results")
      .set("Authorization", `Bearer ${makeJwt(viewer)}`)
      .send({ projectId: project.id, aiTestId: "ai-test-1", status: "PASS" });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Your role does not allow this action");
  });

  it("allows EDITOR to save ai-test-1 result with HTTP 201", async () => {
    const res = await request(app)
      .post("/api/files/ai-test-results")
      .set("Authorization", `Bearer ${makeJwt(editor)}`)
      .send({ aiTestId: "ai-test-1", status: "PASS" });

    expect(res.status).toBe(201);
    expect(res.body.aiTestId).toBe("ai-test-1");
    expect(res.body.status).toBe("PASS");
  });
});

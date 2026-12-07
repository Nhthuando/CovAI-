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

let coverageRoute;
let clearUnifiedDashboardCacheForProject;
let AUTH_PROVIDERS;

try {
  ({ default: coverageRoute } = await import("../routes/coverage.route.js"));
  ({ clearUnifiedDashboardCacheForProject } = await import(
    "../services/unifiedQualityDashboard.service.js"
  ));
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
  app.use("/api/coverage", coverageRoute);
  return app;
}

describe("Unified Dashboard HTTP Endpoint (TC_CD_16)", () => {
  const origJwt = process.env.JWT_SECRET;
  const SNAPSHOT_ID = "s2-coverage-01";

  let app;
  let owner;
  let viewerMember;
  let outsider;
  let project;

  beforeAll(() => {
    process.env.JWT_SECRET =
      process.env.JWT_SECRET || "unified-dashboard-endpoint-test-secret-32c";
    app = buildApp();
  });

  beforeEach(async () => {
    clearUnifiedDashboardCacheForProject(project?.id);
    await testDb.db.project.updateMany({
      data: { activeSnapshotId: null, activeVcsBranchId: null },
    });
    await testDb.db.coverageFile.deleteMany({});
    await testDb.db.coverageSummary.deleteMany({});
    await testDb.db.projectMember.deleteMany({});
    await testDb.db.projectSnapshot.updateMany({
      data: { parentSnapshotId: null, restoredFromSnapshotId: null, vcsBranchId: null },
    });
    await testDb.db.projectSnapshot.deleteMany({});
    await testDb.db.project.deleteMany({});
    await testDb.resetAuthTables();

    owner = await testDb.db.user.create({
      data: {
        name: "Coverage Owner",
        email: "owner.cd16@covai.test",
        passwordHash: "hash",
      },
    });
    viewerMember = await testDb.db.user.create({
      data: {
        name: "Coverage Viewer",
        email: "viewer.cd16@covai.test",
        passwordHash: "hash",
      },
    });
    outsider = await testDb.db.user.create({
      data: {
        name: "Unrelated User",
        email: "outsider.cd16@covai.test",
        passwordHash: "hash",
      },
    });

    project = await testDb.db.project.create({
      data: {
        ownerId: owner.id,
        name: "coverage-pillars-app",
        defaultBranch: "main",
        members: {
          create: [
            { userId: owner.id, role: "OWNER" },
            { userId: viewerMember.id, role: "VIEWER" },
          ],
        },
      },
    });

    await testDb.db.projectSnapshot.create({
      data: {
        id: SNAPSHOT_ID,
        projectId: project.id,
        label: "Analyzed Snapshot",
        versionNumber: 1,
        commitSha: "abc1234",
        storagePath: "storage/projects/test/s2-coverage-01",
        source: "ZIP",
      },
    });

    await testDb.db.project.update({
      where: { id: project.id },
      data: { activeSnapshotId: SNAPSHOT_ID },
    });

    await testDb.db.coverageSummary.create({
      data: {
        snapshotId: SNAPSHOT_ID,
        linesPct: 85.0,
        branchesPct: 75.0,
        funcsPct: 90.0,
        stmtsPct: 86.0,
      },
    });

    await testDb.db.coverageFile.create({
      data: {
        snapshotId: SNAPSHOT_ID,
        filePath: "src/index.js",
        linesPct: 85.0,
        branchesPct: 75.0,
        funcsPct: 90.0,
        stmtsPct: 86.0,
      },
    });
  });

  afterAll(async () => {
    clearUnifiedDashboardCacheForProject(project?.id);
    await testDb.close();
    process.env.JWT_SECRET = origJwt;
  });

  test("TC_CD_16: GET /api/coverage/:snapshotId/unified-dashboard returns HTTP 200 with data.pillars and resourceUsage for project.read member", async () => {
    const token = makeJwt(viewerMember);

    const res = await request(app)
      .get(`/api/coverage/${SNAPSHOT_ID}/unified-dashboard`)
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toBeDefined();
    expect(res.body.data.pillars).toEqual(
      expect.objectContaining({
        unit: expect.any(Object),
        integration: expect.any(Object),
        system: expect.any(Object),
      }),
    );
    expect(res.body.data.resourceUsage).toBeDefined();
  });

  test("enforces authentication (401) and non-member rejection (404)", async () => {
    const unauthRes = await request(app).get(
      `/api/coverage/${SNAPSHOT_ID}/unified-dashboard`,
    );
    expect(unauthRes.status).toBe(401);

    const outsiderRes = await request(app)
      .get(`/api/coverage/${SNAPSHOT_ID}/unified-dashboard`)
      .set("Authorization", `Bearer ${makeJwt(outsider)}`);
    expect(outsiderRes.status).toBe(404);
  });
});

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

let projectRoute;
let AUTH_PROVIDERS;

try {
  ({ default: projectRoute } = await import("../routes/project.route.js"));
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
  app.use("/api/projects", projectRoute);
  return app;
}

describe("Coverage Parse Body Validation & Project Scoping (TC_COV_24 & TC_COV_25)", () => {
  const origJwt = process.env.JWT_SECRET;

  let app;
  let owner;
  let viewer;
  let p1;
  let p2;

  beforeAll(() => {
    process.env.JWT_SECRET =
      process.env.JWT_SECRET || "coverage-parse-validation-secret-32c";
    app = buildApp();
  });

  beforeEach(async () => {
    await testDb.db.project.updateMany({
      data: { activeSnapshotId: null, activeVcsBranchId: null },
    });
    await testDb.db.projectMember.deleteMany({});
    await testDb.db.projectSnapshot.updateMany({
      data: { parentSnapshotId: null, restoredFromSnapshotId: null, vcsBranchId: null },
    });
    await testDb.db.projectSnapshot.deleteMany({});
    await testDb.db.project.deleteMany({});
    await testDb.resetAuthTables();

    owner = await testDb.db.user.create({
      data: {
        name: "Owner User",
        email: "owner.cov@covai.test",
        passwordHash: "hash",
      },
    });
    viewer = await testDb.db.user.create({
      data: {
        name: "Viewer User",
        email: "viewer.cov@covai.test",
        passwordHash: "hash",
      },
    });

    p1 = await testDb.db.project.create({
      data: {
        id: "p1",
        ownerId: owner.id,
        name: "project-one",
        members: {
          create: [
            { userId: owner.id, role: "OWNER" },
            { userId: viewer.id, role: "VIEWER" },
          ],
        },
      },
    });

    p2 = await testDb.db.project.create({
      data: {
        id: "p2",
        ownerId: owner.id,
        name: "project-two",
        members: {
          create: [{ userId: owner.id, role: "OWNER" }],
        },
      },
    });

    await testDb.db.projectSnapshot.create({
      data: {
        id: "s2",
        projectId: p2.id,
        label: "P2 Snapshot",
        versionNumber: 1,
        storagePath: "storage/projects/p2/snapshots/s2",
        source: "ZIP",
      },
    });
  });

  afterAll(async () => {
    await testDb.close();
    process.env.JWT_SECRET = origJwt;
  });

  test("TC_COV_24: POST /api/projects/p1/coverage/parse rejects missing or numeric snapshotId with HTTP 400", async () => {
    const ownerToken = makeJwt(owner);

    const missingRes = await request(app)
      .post(`/api/projects/${p1.id}/coverage/parse`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ coverageReport: {} });

    expect(missingRes.status).toBe(400);
    expect(missingRes.body.success).toBe(false);
    expect(missingRes.body.message).toBe("snapshotId is required and must be a string");

    const numericRes = await request(app)
      .post(`/api/projects/${p1.id}/coverage/parse`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ snapshotId: 17, coverageReport: {} });

    expect(numericRes.status).toBe(400);
    expect(numericRes.body.success).toBe(false);
    expect(numericRes.body.message).toBe("snapshotId is required and must be a string");
  });

  test("TC_COV_25: POST /api/projects/p1/coverage/parse rejects snapshot belonging to p2 with HTTP 404 'Snapshot not found for this project'", async () => {
    const ownerToken = makeJwt(owner);

    const res = await request(app)
      .post(`/api/projects/${p1.id}/coverage/parse`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ snapshotId: "s2", coverageReport: {} });

    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toBe("Snapshot not found for this project");
  });

  test("enforces tests.run capability check (403 for VIEWER) even with invalid numeric snapshotId", async () => {
    const viewerToken = makeJwt(viewer);

    const res = await request(app)
      .post(`/api/projects/${p1.id}/coverage/parse`)
      .set("Authorization", `Bearer ${viewerToken}`)
      .send({ snapshotId: 17, coverageReport: {} });

    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  });
});

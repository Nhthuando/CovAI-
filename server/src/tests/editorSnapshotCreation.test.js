import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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
let computeSnapshotContentHash;
let buildUnifiedQualityDashboard;
let clearUnifiedDashboardCacheForProject;
let AUTH_PROVIDERS;
let AUTH_ERROR_CODES;

try {
  ({ default: projectRoute } = await import("../routes/project.route.js"));
  ({ computeSnapshotContentHash } = await import("../services/project.service.js"));
  ({
    buildUnifiedQualityDashboard,
    clearUnifiedDashboardCacheForProject,
  } = await import("../services/unifiedQualityDashboard.service.js"));
  ({ AUTH_PROVIDERS } = await import("../../../shared/versionControlMode.js"));
  ({ AUTH_ERROR_CODES } = await import("../../../shared/authValidation.js"));
} catch (error) {
  await testDb.close().catch(() => {});
  throw error;
}

function makeJwt(user, authProvider) {
  return jwt.sign(
    {
      userId: user.id,
      userEmail: user.email,
      userName: user.name,
      authProvider,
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

describe("Editor Snapshot Creation Authorization & Execution (TC_SNP_21)", () => {
  const origJwt = process.env.JWT_SECRET;
  const createdProjectIds = new Set();

  let app;
  let owner;
  let emailEditor;
  let emailViewer;
  let githubEditor;
  let project;
  let snap1;
  let tempDir;
  let workspaceRoot;

  beforeAll(() => {
    process.env.JWT_SECRET =
      process.env.JWT_SECRET || "editor-snapshot-creation-test-secret-32c";
    app = buildApp();
  });

  beforeEach(async () => {
    clearUnifiedDashboardCacheForProject(project?.id);
    await testDb.db.project.updateMany({
      data: { activeSnapshotId: null, activeVcsBranchId: null },
    });
    await testDb.db.projectEvent.deleteMany({});
    await testDb.db.projectMutation.deleteMany({});
    await testDb.db.projectFileVersion.deleteMany({});
    await testDb.db.projectMember.deleteMany({});
    await testDb.db.projectSnapshot.updateMany({
      data: { parentSnapshotId: null, restoredFromSnapshotId: null, vcsBranchId: null },
    });
    await testDb.db.projectSnapshot.deleteMany({});
    await testDb.db.project.deleteMany({});
    await testDb.resetAuthTables();

    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "covai-editor-snap-"));
    workspaceRoot = path.join(tempDir, "workspace");
    await fsp.mkdir(workspaceRoot, { recursive: true });
    await fsp.writeFile(
      path.join(workspaceRoot, "index.js"),
      "export const version = 1;\n",
      "utf8",
    );
    await fsp.writeFile(path.join(workspaceRoot, "package.json"), "{}\n", "utf8");

    owner = await testDb.db.user.create({
      data: {
        email: "owner.snp21@covai.test",
        name: "Project Owner",
        passwordHash: "hash",
        lastAuthProvider: AUTH_PROVIDERS.EMAIL,
      },
    });
    emailEditor = await testDb.db.user.create({
      data: {
        email: "editor.snp21@covai.test",
        name: "Email Editor",
        passwordHash: "hash",
        lastAuthProvider: AUTH_PROVIDERS.EMAIL,
      },
    });
    emailViewer = await testDb.db.user.create({
      data: {
        email: "viewer.snp21@covai.test",
        name: "Email Viewer",
        passwordHash: "hash",
        lastAuthProvider: AUTH_PROVIDERS.EMAIL,
      },
    });
    githubEditor = await testDb.db.user.create({
      data: {
        email: "gh.editor.snp21@users.noreply.github.com",
        name: "GitHub Editor",
        passwordHash: "hash",
        lastAuthProvider: AUTH_PROVIDERS.GITHUB,
        githubUserId: "554433",
        githubLogin: "gh-editor",
      },
    });

    project = await testDb.db.project.create({
      data: {
        name: "editor-snapshot-demo",
        ownerId: owner.id,
        defaultBranch: "main",
        members: {
          create: [
            { userId: owner.id, role: "OWNER" },
            { userId: emailEditor.id, role: "EDITOR" },
            { userId: emailViewer.id, role: "VIEWER" },
            { userId: githubEditor.id, role: "EDITOR" },
          ],
        },
      },
    });
    createdProjectIds.add(project.id);

    const initialHash = await computeSnapshotContentHash(workspaceRoot);
    snap1 = await testDb.db.projectSnapshot.create({
      data: {
        projectId: project.id,
        source: "ZIP",
        checksum: `${initialHash}_v1`,
        contentHash: initialHash,
        label: "Release 1",
        versionNumber: 1,
        commitMessage: "Initial archive ingest",
        authorId: owner.id,
        storagePath: workspaceRoot,
        rootDir: workspaceRoot,
      },
    });

    await testDb.db.project.update({
      where: { id: project.id },
      data: { activeSnapshotId: snap1.id },
    });
  });

  afterEach(async () => {
    if (tempDir) {
      await fsp.rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
    for (const projectId of createdProjectIds) {
      const storageDir = path.resolve("storage/projects", projectId);
      if (fs.existsSync(storageDir)) {
        await fsp.rm(storageDir, { recursive: true, force: true });
      }
      clearUnifiedDashboardCacheForProject(projectId);
    }
    createdProjectIds.clear();
  });

  afterAll(async () => {
    await testDb.close();
    process.env.JWT_SECRET = origJwt;
  });

  test("TC_SNP_21: email-authenticated EDITOR creates snapshot from saved changes (HTTP 201) and refreshes dashboard snapshot list", async () => {
    const editorToken = makeJwt(emailEditor, AUTH_PROVIDERS.EMAIL);

    // Warm unified dashboard cache on Release 1 before creating Release 2
    const beforeVm = await buildUnifiedQualityDashboard({
      snapshotId: snap1.id,
      userId: emailEditor.id,
    });
    expect(beforeVm.context.snapshots.map((s) => s.id)).toEqual([snap1.id]);
    expect(beforeVm.context.snapshots[0].label).toMatch(/^Release 1/);

    // Save source change as EDITOR via real GET + PUT /file-content endpoints
    const fileRes = await request(app)
      .get(`/api/projects/${project.id}/file-content`)
      .query({ path: "index.js", snapshotId: snap1.id })
      .set("Authorization", `Bearer ${editorToken}`)
      .expect(200);

    expect(fileRes.body.data.content).toContain("export const version = 1;");

    await request(app)
      .put(`/api/projects/${project.id}/file-content`)
      .set("Authorization", `Bearer ${editorToken}`)
      .send({
        path: "index.js",
        content: "export const version = 2;\n",
        snapshotId: snap1.id,
        expectedVersion: fileRes.body.data.version,
      })
      .expect(200);

    // Create snapshot as EDITOR
    const createRes = await request(app)
      .post(`/api/projects/${project.id}/snapshots`)
      .set("Authorization", `Bearer ${editorToken}`)
      .send({
        label: "Release 2",
        message: "Update version constant",
      });

    expect(createRes.status).toBe(201);
    expect(createRes.body.success).toBe(true);
    expect(createRes.body.data.label).toBe("Release 2");
    expect(createRes.body.data.versionNumber).toBe(2);

    const createdSnapshot = await testDb.db.projectSnapshot.findUnique({
      where: { id: createRes.body.data.id },
      select: { id: true, label: true, storagePath: true, rootDir: true },
    });
    expect(createdSnapshot?.label).toBe("Release 2");

    const metaRaw = await fsp.readFile(
      path.join(createdSnapshot.storagePath, ".covai-checkpoint.json"),
      "utf8",
    );
    const meta = JSON.parse(metaRaw);
    expect(meta.label).toBe("Release 2");
    expect(meta.message).toBe("Update version constant");

    const checkpointContent = await fsp.readFile(
      path.join(createdSnapshot.rootDir, "index.js"),
      "utf8",
    );
    expect(checkpointContent).toBe("export const version = 2;\n");

    // Re-querying Release 1 unified dashboard immediately must now see Release 2 and Release 1
    const afterVm = await buildUnifiedQualityDashboard({
      snapshotId: snap1.id,
      userId: emailEditor.id,
    });
    expect(afterVm.context.snapshots.map((s) => s.id)).toEqual([
      createRes.body.data.id,
      snap1.id,
    ]);
    expect(afterVm.context.snapshots.map((s) => s.label)).toEqual([
      expect.stringMatching(/^Release 2/),
      expect.stringMatching(/^Release 1/),
    ]);
  });

  test("email-authenticated VIEWER is forbidden (403) from creating a project snapshot", async () => {
    const viewerToken = makeJwt(emailViewer, AUTH_PROVIDERS.EMAIL);

    const res = await request(app)
      .post(`/api/projects/${project.id}/snapshots`)
      .set("Authorization", `Bearer ${viewerToken}`)
      .send({
        label: "Unauthorized Release",
        message: "Viewer attempt",
      });

    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  });

  test("GitHub-authenticated EDITOR is rejected (403 AUTH_PROVIDER_MISMATCH) on local snapshot checkpoint creation", async () => {
    const ghToken = makeJwt(githubEditor, AUTH_PROVIDERS.GITHUB);

    const res = await request(app)
      .post(`/api/projects/${project.id}/snapshots`)
      .set("Authorization", `Bearer ${ghToken}`)
      .send({
        label: "GitHub Mode Release",
        message: "Should fail provider guard",
      });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe(AUTH_ERROR_CODES.AUTH_PROVIDER_MISMATCH);
  });
});

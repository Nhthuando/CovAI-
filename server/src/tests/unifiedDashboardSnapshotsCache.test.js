import { jest } from "@jest/globals";
import { createAuthTestDatabase } from "./helpers/authTestDatabase.js";

jest.setTimeout(30000);
const testDb = await createAuthTestDatabase();

jest.unstable_mockModule("../config/prisma.js", () => ({
  default: testDb.db,
}));

let buildUnifiedQualityDashboard;
let clearUnifiedDashboardCacheForProject;
let activateProjectSnapshot;
let AUTH_PROVIDERS;

try {
  ({
    buildUnifiedQualityDashboard,
    clearUnifiedDashboardCacheForProject,
  } = await import("../services/unifiedQualityDashboard.service.js"));
  ({ activateProjectSnapshot } = await import("../services/project.service.js"));
  ({ AUTH_PROVIDERS } = await import("../../../shared/versionControlMode.js"));
} catch (error) {
  await testDb.close().catch(() => {});
  throw error;
}

describe("Unified Dashboard Snapshot Cache Invalidation (TC_SNP_09)", () => {
  let owner;
  let project;
  let snap1;
  let snap2;

  beforeEach(async () => {
    clearUnifiedDashboardCacheForProject(project?.id);
    await testDb.db.projectSnapshot.deleteMany();
    await testDb.db.project.deleteMany();
    await testDb.db.user.deleteMany();

    owner = await testDb.db.user.create({
      data: {
        name: "Owner User",
        email: "owner.snp09@covai.test",
        passwordHash: "hash",
      },
    });

    project = await testDb.db.project.create({
      data: {
        ownerId: owner.id,
        name: "release-app",
        defaultBranch: "main",
      },
    });

    snap1 = await testDb.db.projectSnapshot.create({
      data: {
        id: "snap-release-1",
        projectId: project.id,
        label: "Release 1",
        versionNumber: 1,
        commitSha: "1111111",
        storagePath: "storage/projects/test/snap-release-1",
        source: "ZIP",
        createdAt: new Date("2026-12-01T10:00:00.000Z"),
      },
    });

    await testDb.db.project.update({
      where: { id: project.id },
      data: { activeSnapshotId: snap1.id },
    });
  });

  afterAll(async () => {
    await testDb.close();
  });

  test("activating another snapshot clears previously cached snapshot payloads for the same project", async () => {
    const initialVm = await buildUnifiedQualityDashboard({
      snapshotId: snap1.id,
      userId: owner.id,
    });
    expect(initialVm.context.snapshots.map((s) => s.id)).toEqual([snap1.id]);

    // Store Release 2 in DB while snap1 is still inside the 15s fast-cache window
    snap2 = await testDb.db.projectSnapshot.create({
      data: {
        id: "snap-release-2",
        projectId: project.id,
        label: "Release 2",
        versionNumber: 2,
        commitSha: "2222222",
        storagePath: "storage/projects/test/snap-release-2",
        source: "ZIP",
        createdAt: new Date("2026-12-02T10:00:00.000Z"),
      },
    });

    await activateProjectSnapshot({
      projectId: project.id,
      snapshotId: snap2.id,
      userId: owner.id,
      authProvider: AUTH_PROVIDERS.EMAIL,
    });

    // Re-querying snap1 immediately (within 15s TTL) must NOT serve stale 1-snapshot cache
    const refreshedSnap1Vm = await buildUnifiedQualityDashboard({
      snapshotId: snap1.id,
      userId: owner.id,
    });

    expect(refreshedSnap1Vm.context.snapshots.map((s) => s.id)).toEqual([
      snap2.id,
      snap1.id,
    ]);
  });

  test("clearUnifiedDashboardCacheForProject invalidates all cached snapshots under a project", async () => {
    await buildUnifiedQualityDashboard({
      snapshotId: snap1.id,
      userId: owner.id,
    });

    snap2 = await testDb.db.projectSnapshot.create({
      data: {
        id: "snap-release-2b",
        projectId: project.id,
        label: "Release 2",
        versionNumber: 2,
        commitSha: "3333333",
        storagePath: "storage/projects/test/snap-release-2b",
        source: "ZIP",
        createdAt: new Date("2026-12-03T10:00:00.000Z"),
      },
    });

    clearUnifiedDashboardCacheForProject(project.id);

    const rebuilt = await buildUnifiedQualityDashboard({
      snapshotId: snap1.id,
      userId: owner.id,
    });
    expect(rebuilt.context.snapshots.map((s) => s.id)).toEqual([
      snap2.id,
      snap1.id,
    ]);
  });
});

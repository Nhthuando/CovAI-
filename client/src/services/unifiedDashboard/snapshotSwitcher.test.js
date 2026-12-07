import test from "node:test";
import assert from "node:assert/strict";
import {
  adaptUnifiedDashboard,
  resolveEffectiveSnapshots,
} from "./unifiedDashboard.adapter.js";

test("TC_SNP_09: resolveEffectiveSnapshots keeps all snapshots when backend payload only returned 1 while /snapshots returned 2", () => {
  const backendSnapshots = [
    { id: "snap-release-2", label: "Release 2", versionNumber: 2 },
  ];
  const projectSnapshots = [
    { id: "snap-release-2", label: "Release 2", versionNumber: 2 },
    { id: "snap-release-1", label: "Release 1", versionNumber: 1 },
  ];

  const merged = resolveEffectiveSnapshots(backendSnapshots, projectSnapshots);
  assert.equal(merged.length, 2);
  assert.deepEqual(
    merged.map((s) => s.id),
    ["snap-release-2", "snap-release-1"],
  );
});

test("TC_SNP_09: resolveEffectiveSnapshots keeps all snapshots when fallback list only has active snapshot (take: 1)", () => {
  const backendSnapshots = [
    { id: "snap-release-2", label: "Release 2", versionNumber: 2 },
    { id: "snap-release-1", label: "Release 1", versionNumber: 1 },
  ];
  const fallbackSnapshots = [
    { id: "snap-release-2", label: "Release 2", versionNumber: 2 },
  ];

  const merged = resolveEffectiveSnapshots(backendSnapshots, fallbackSnapshots);
  assert.equal(merged.length, 2);
  assert.deepEqual(
    merged.map((s) => s.label),
    ["Release 2", "Release 1"],
  );
});

test("TC_SNP_09: adaptUnifiedDashboard exposes both snapshots and resolves selected snapshotId metadata", () => {
  const vm = adaptUnifiedDashboard({
    unifiedBackendRaw: {
      context: {
        projectId: "proj-1",
        projectName: "CovAI App",
        snapshotId: "snap-release-1",
        snapshotLabel: "Release 1",
        snapshots: [{ id: "snap-release-2", label: "Release 2" }],
      },
      pillars: {},
    },
    context: {
      projectId: "proj-1",
      snapshotId: "snap-release-1",
      snapshots: [
        { id: "snap-release-2", label: "Release 2" },
        { id: "snap-release-1", label: "Release 1" },
      ],
    },
  });

  assert.equal(vm.context.snapshotId, "snap-release-1");
  assert.equal(vm.context.snapshots.length, 2);
  assert.ok(vm.context.snapshots.some((s) => s.id === "snap-release-1"));
  assert.ok(vm.context.snapshots.some((s) => s.id === "snap-release-2"));
});

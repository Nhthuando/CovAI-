import { afterAll, expect, test } from "@jest/globals";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { withProject } from "../../helpers/project-fixtures.mjs";
import { addProjectMember, projectApi } from "../../helpers/project.mjs";
import { supertestFiles } from "../runner-fixtures.mjs";

afterAll(disconnectDb);
const comparePath = (snapshot) => "/coverage/" + snapshot.id + "/integration/version-compare";

test("TC_AW_11 denies a viewer each test runner", () => withProject("aw11", supertestFiles,
  async ({ project, snapshot }) => {
    const viewer = await addProjectMember(project, "VIEWER", "aw11-viewer");
    for (const [kind, body] of [["unit", { framework: "jest" }], ["integration", {}], ["system", { framework: "playwright" }]]) {
      const response = await projectApi(viewer).post("/coverage/" + snapshot.id + "/" + kind + "/run").send(body);
      expect(response.status).toBe(403);
      expect(response.body.code).toBe("CAPABILITY_DENIED");
    }
  }), 240_000);

test("TC_AW_16 requires both integration versions to compare", () => withProject("aw16", supertestFiles,
  async ({ client, snapshot }) => {
    for (const query of [{ versionAId: "run-a" }, { versionBId: "run-b" }]) {
      const response = await client.get(comparePath(snapshot)).query({ type: "RUN_TESTS", ...query });
      expect(response.status).toBe(400);
      expect(response.body.message).toBe("versionAId and versionBId query parameters are required.");
    }
  }), 240_000);

test("TC_AW_17 compares two completed Supertest runs", () => withProject("aw17", supertestFiles,
  async ({ client, snapshot }) => {
    const db = await getDb();
    const seed = (day) => db.testRun.create({ data: {
      snapshotId: snapshot.id, type: "SUPERTEST", totalTests: 1, passedTests: 1, failedTests: 0,
      skippedTests: 0, durationMs: 100, status: "PASSED",
      startedAt: new Date("2026-01-" + day + "T00:00:00Z"),
      finishedAt: new Date("2026-01-" + day + "T00:00:01Z"),
    } });
    const earlier = await seed("01");
    const later = await seed("02");
    const response = await client.get(comparePath(snapshot)).query({
      type: "RUN_TESTS", versionAId: earlier.id, versionBId: later.id,
    });
    expect(response.status).toBe(200);
  }), 240_000);

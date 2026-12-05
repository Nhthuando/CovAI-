import { afterAll, expect, test } from "@jest/globals";
import { api } from "../../helpers/api.mjs";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { withProject } from "../../helpers/project-fixtures.mjs";
import { addProjectMember, projectApi } from "../../helpers/project.mjs";
import { cancelRunnerJobs, cypressFiles, playwrightFiles, supertestFiles } from "../runner-fixtures.mjs";

const coverageRun = (snapshot, runner) => "/coverage/" + snapshot.id + "/" + runner + "/run";
const projectRun = (project, runner) => "/projects/" + project.id + "/run-" + runner;
afterAll(disconnectDb);

test("TC_RUN_10 lets an owner cancel a running Supertest coverage job", () => withProject("run10", supertestFiles,
  async ({ client, project, snapshot, user }) => {
    const db = await getDb();
    const job = await db.job.create({ data: {
      projectId: project.id, snapshotId: snapshot.id, userId: user.userId,
      status: "RUNNING", type: "SUPERTEST_COVERAGE", startedAt: new Date(),
    } });
    try {
      const response = await client.post("/job/" + job.id + "/cancel");
      expect(response.status).toBe(200);
      expect(response.body.job.status).toBe("CANCELED");
    } finally {
      await db.job.updateMany({ where: { id: job.id, status: "RUNNING" }, data: {
        status: "CANCELED", finishedAt: new Date(),
      } });
    }
  }), 240_000);

test("TC_RUN_23 returns a job ID for the named Supertest test run", () => withProject("run23", supertestFiles,
  async ({ client, snapshot }) => {
    const installed = await client.post("/coverage/" + snapshot.id + "/integration/install-dependencies")
      .send({ framework: "supertest" }).timeout({ deadline: 180_000 });
    expect(installed.status).toBe(200);
    let response;
    try {
      response = await client.post(coverageRun(snapshot, "supertest"))
        .send({ targetTestNames: ["GET /health returns 200"] });
      expect(response.status).toBe(202);
      expect(response.body.jobId).toEqual(expect.stringMatching(/\S/));
    } finally {
      await cancelRunnerJobs(client, response?.body);
    }
  }), 240_000);

test("TC_RUN_24 rejects an unknown coverage type", () => withProject("run24", supertestFiles,
  async ({ client, snapshot }) => {
    const response = await client.post(coverageRun(snapshot, "unknown")).send({});
    expect(response.status).toBe(400);
    expect(response.body.message).toBe("coverageType must be unit, integration, or system.");
  }), 240_000);

test("TC_RUN_25 admits a Playwright system coverage analysis job", () => withProject("run25", playwrightFiles,
  async ({ client, snapshot }) => {
    let response;
    try {
      response = await client.post(coverageRun(snapshot, "system")).send({ framework: "playwright" });
      expect(response.status).toBe(202);
      expect(response.body.data.job.type).toBe("SYSTEM_TEST_ANALYSIS");
    } finally {
      await cancelRunnerJobs(client, response?.body);
    }
  }), 240_000);

test("TC_RUN_26 admits both direct system runner endpoints", async () => {
  for (const [runner, files] of [["playwright", playwrightFiles], ["cypress", cypressFiles]]) {
    await withProject("run26-" + runner, files, async ({ client, project, snapshot }) => {
      let response;
      try {
        response = await client.post(projectRun(project, runner)).send({ snapshotId: snapshot.id });
        expect(response.status).toBe(202);
        expect(response.body.data.job.type).toBe("SYSTEM_TEST_ANALYSIS");
      } finally {
        await cancelRunnerJobs(client, response?.body);
      }
    });
  }
}, 240_000);

test("TC_RUN_27 requires authentication for each runner route", async () => {
  for (const path of [
    "/coverage/snap_supertest/supertest/run", "/coverage/snap_supertest/integration/run",
    "/coverage/snap_e2e/system/run", "/projects/project_e2e/run-playwright",
    "/projects/project_e2e/run-cypress", "/projects/project_supertest/run-integration-tests",
  ]) {
    const response = await api().post(path).send({});
    expect(response.status).toBe(401);
    expect(response.body.message).toBe("Token not found!");
  }
});

test("TC_RUN_28 denies a viewer both run capabilities", () => withProject("run28", supertestFiles,
  async ({ project, snapshot }) => {
    const viewer = await addProjectMember(project, "VIEWER", "run28-viewer");
    for (const path of [coverageRun(snapshot, "integration"), projectRun(project, "playwright")]) {
      const response = await projectApi(viewer).post(path).send({});
      expect(response.status).toBe(403);
      expect(response.body.code).toBe("CAPABILITY_DENIED");
    }
  }), 240_000);

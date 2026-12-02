import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { createTestProject, createTestUser } from "../../helpers/fixtures.mjs";
import { disconnectDb } from "../../helpers/db.mjs";
import { addProjectMember, projectApi } from "../../helpers/project.mjs";
import { cleanupProject } from "../../helpers/project-fixtures.mjs";

let owner;
let project;
beforeAll(async () => {
  owner = await createTestUser("s7-manual");
  project = await createTestProject(owner, "s7-manual");
});
afterAll(async () => {
  try {
    if (project) await cleanupProject(owner, project.id);
  } finally {
    await disconnectDb();
  }
}, 240_000);

test("TC_MAN_12 prevents a viewer from changing the Chatbot Evaluation toggle", async () => {
  const viewer = await addProjectMember(project, "VIEWER", "s7-manual-viewer");
  const response = await projectApi(viewer).patch(`/projects/${project.id}/ai-evaluations/settings/toggle`)
    .send({ enabled: false });
  expect(response.status).toBe(403);
  expect(response.body.message).toBe("Your role does not allow this action");
});

import { setTimeout as delay } from "node:timers/promises";
import { createTestProject, createTestUser } from "./fixtures.mjs";
import { ingestSnapshot, projectApi } from "./project.mjs";

export async function cleanupProject(user, projectId) {
  const deadline = Date.now() + 120_000;
  try {
    do {
      const { status } = await projectApi(user).delete(`/projects/${projectId}`).timeout({ deadline: 5_000 });
      if ([200, 204, 404].includes(status)) return;
      if (status !== 409 || Date.now() >= deadline) {
        console.warn(`Could not clean up QA project ${projectId} (HTTP ${status}).`);
        return;
      }
      await delay(Math.min(2_000, deadline - Date.now()));
    } while (true);
  } catch (error) {
    console.warn(`Could not clean up QA project ${projectId}: ${error.message}`);
  }
}

export async function withProject(tag, files, run, name) {
  const user = await createTestUser(tag);
  const project = await createTestProject(user, tag, name);
  try {
    const snapshot = files ? await ingestSnapshot(user, project.id, files) : null;
    return await run({ user, project, snapshot, client: projectApi(user) });
  } finally {
    await cleanupProject(user, project.id);
  }
}


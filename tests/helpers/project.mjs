import { expect } from "@playwright/test";
import { api, authHeader } from "./api.mjs";
import { zipFiles } from "./archive.mjs";
import { getDb } from "./db.mjs";
import { createTestUser } from "./fixtures.mjs";

export function projectApi(user) {
  if (!user.accessToken) throw new Error("A test user access token is required.");
  const client = api();
  const headers = authHeader(user.accessToken);
  return {
    get: (path) => client.get(path).set(headers),
    post: (path) => client.post(path).set(headers),
    put: (path) => client.put(path).set(headers),
    patch: (path) => client.patch(path).set(headers),
    delete: (path) => client.delete(path).set(headers),
  };
}

export async function addProjectMember(project, role, tag) {
  const member = await createTestUser(tag);
  if (!member.email.startsWith("qa-auto-")) throw new Error("A QA member is required.");
  // The invitation endpoint returns public metadata. The acceptance token is delivered by email.
  const db = await getDb();
  await db.projectMember.create({ data: { projectId: project.id, userId: member.userId, role } });
  return member;
}

export function uploadArchive(user, projectId, bytes, filename = "project.zip") {
  return projectApi(user).post(`/projects/${projectId}/upload-zip`).attach("file", bytes, filename);
}

export function validateArchive(user, bytes, filename = "project.zip") {
  return projectApi(user).post("/projects/validate-archive").attach("file", bytes, filename);
}

export async function ingestSnapshot(user, projectId, files, filename = "project.zip") {
  const { status, body } = await uploadArchive(user, projectId, zipFiles(files), filename);
  if (status !== 201) throw new Error(`Could not upload ${filename} (HTTP ${status}): ${body.message}`);
  await expect.poll(async () => {
    const response = await projectApi(user).get(`/job/${body.job.id}`).query({ summary: "true" });
    return response.body.job?.status ?? response.status;
  }, { timeout: 45_000, message: `Ingest job ${body.job.id} should succeed` }).toBe("SUCCESS");
  return body.snapshot;
}

export async function saveSource(user, projectId, snapshotId, content) {
  const client = projectApi(user);
  const endpoint = `/projects/${projectId}/file-content`;
  const path = "index.js";
  const current = await client.get(endpoint).query({ snapshotId, path });
  if (current.status !== 200) {
    throw new Error(`Could not read source version (HTTP ${current.status}): ${current.body.message}`);
  }
  const { version: expectedVersion, workspaceRevision: expectedWorkspaceRevision } = current.body.data;
  const response = await client.put(endpoint).send({
    snapshotId, path, content, expectedVersion, expectedWorkspaceRevision,
  });
  if (response.status !== 200) {
    throw new Error(`Could not save source (HTTP ${response.status}): ${response.body.message}`);
  }
}

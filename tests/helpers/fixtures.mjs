import { randomUUID } from "node:crypto";
import { api, authHeader, registerUser } from "./api.mjs";
import { uniqueEmail } from "./net.mjs";

export async function createTestUser(tag, { name = "QA Fixture", password = "P@ssword123" } = {}) {
  const email = uniqueEmail(tag);
  const response = await registerUser({ name, email, password });
  if (response.status !== 201) {
    throw new Error(`Could not register ${tag} test fixture (HTTP ${response.status}).`);
  }
  return { name, email, password, userId: response.body.userId, accessToken: response.accessToken };
}

export async function createTestProject({ accessToken }, tag, name = `qa-auto-${tag}-${randomUUID().slice(0, 8)}`) {
  const response = await api().post("/projects").set(authHeader(accessToken)).send({ name });
  if (response.status !== 201) {
    throw new Error(`Could not create ${tag} test project (HTTP ${response.status}).`);
  }
  return response.body.data;
}

export async function deleteTestProject({ accessToken }, projectId) {
  const response = await api().delete(`/projects/${projectId}`).set(authHeader(accessToken));
  if (![200, 204, 404].includes(response.status)) {
    throw new Error(`Could not delete test project ${projectId} (HTTP ${response.status}).`);
  }
}

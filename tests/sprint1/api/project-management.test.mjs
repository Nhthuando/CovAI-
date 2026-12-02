import { afterAll, expect, test } from "@jest/globals";
import { api } from "../../helpers/api.mjs";
import { bufferResponse, rarFiles, readZip, smallTarGz, zipFiles } from "../../helpers/archive.mjs";
import { disconnectDb } from "../../helpers/db.mjs";
import { createTestProject, createTestUser, deleteTestProject } from "../../helpers/fixtures.mjs";
import { addProjectMember, ingestSnapshot, projectApi, uploadArchive, validateArchive } from "../../helpers/project.mjs";

afterAll(disconnectDb);

const sourceFiles = { "package.json": '{"name":"checkout-service"}', "src/index.js": "module.exports = 1;" };

test("TC_PM_04 ZIP and RAR archives upload successfully", async () => {
  const owner = await createTestUser("pm04");
  for (const [extension, build] of [["zip", zipFiles], ["rar", rarFiles]]) {
    const project = await createTestProject(owner, `pm04-${extension}`);
    const response = await uploadArchive(owner, project.id, build(sourceFiles), `checkout-service.${extension}`);
    expect(response.status).toBe(201);
  }
});

test("TC_PM_05 Python-only archive is rejected", async () => {
  const owner = await createTestUser("pm05");
  const response = await validateArchive(owner, zipFiles({ "main.py": "print(1)" }), "python-only.zip");
  expect(response.status).toBe(400);
  expect(response.body.message).toBe(
    "Unsupported project. CovAI requires JavaScript or TypeScript in the project (detected language: Python).",
  );
});

test("TC_PM_20 project names accept both inclusive length boundaries", async () => {
  const owner = await createTestUser("pm20");
  const projects = [];
  try {
    for (const name of ["abc", "a".repeat(100)]) {
      const response = await projectApi(owner).post("/projects").send({ name });
      if (response.body.data?.id) projects.push(response.body.data.id);
      expect(response.status).toBe(201);
    }
  } finally {
    await Promise.all(projects.map((id) => deleteTestProject(owner, id)));
  }
});

test("TC_PM_21 project listing requires an access token", async () => {
  const response = await api().get("/projects");
  expect(response.status).toBe(401);
  expect(response.body.message).toBe("Token not found!");
});

test("TC_PM_22 editors and viewers cannot delete or change project lifecycle", async () => {
  const owner = await createTestUser("pm22");
  const project = await createTestProject(owner, "pm22");
  const path = `/projects/${project.id}`;
  for (const role of ["EDITOR", "VIEWER"]) {
    const member = await addProjectMember(project, role, `pm22-${role.toLowerCase()}`);
    const client = projectApi(member);
    for (const request of [client.delete(path), client.patch(`${path}/status`).send({ lifecycleStatus: "DOING" })]) {
      const response = await request;
      expect(response.status).toBe(403);
      expect(response.body.message).toBe("Your role does not allow this action");
    }
  }
});

test("TC_PM_23 an absent project ID returns Project not found", async () => {
  const user = await createTestUser("pm23");
  const response = await projectApi(user).get("/projects/00000000-0000-4000-8000-000000000001");
  expect(response.status).toBe(404);
  expect(response.body.message).toBe("Project not found");
});

test("TC_PM_24 invalid project fields return their respective validation messages", async () => {
  const user = await createTestUser("pm24");
  const fixtures = [
    ["name", "   ", "Project name is required"],
    ["name", "ab", "Project name must be at least 3 characters"],
    ["name", "a".repeat(101), "Project name cannot exceed 100 characters"],
    ["description", "a".repeat(1001), "Description cannot exceed 1000 characters"],
    ["defaultBranch", "a".repeat(101), "Branch name too long"],
    ["repoUrl", "not-a-url", "Invalid repository URL"],
    ["repoUrl", "https://example.com/acme/checkout-service", "Only GitHub repositories are supported"],
  ];
  for (const [field, value, message] of fixtures) {
    const response = await projectApi(user).post("/projects")
      .send({ name: "qa-auto-checkout-service", [field]: value });
    expect(response.status).toBe(400);
    expect(response.body.message).toBe(message);
  }
});

test("TC_PM_25 duplicate project names are rejected for the same owner", async () => {
  const owner = await createTestUser("pm25");
  const { name } = await createTestProject(owner, "pm25");
  const response = await projectApi(owner).post("/projects").send({ name });
  expect(response.status).toBe(409);
  expect(response.body.message).toBe("Project already exists");
});

test("TC_PM_26 the twentieth project is accepted and the twenty-first is rejected", async () => {
  const owner = await createTestUser("pm26");
  for (let i = 1; i <= 19; i++) await createTestProject(owner, `pm26-${i}`);
  const client = projectApi(owner);
  expect((await client.post("/projects").send({ name: "qa-auto-checkout-20" })).status).toBe(201);
  const response = await client.post("/projects").send({ name: "qa-auto-checkout-21" });
  expect(response.status).toBe(400);
  expect(response.body.message).toBe("Maximum number of projects reached");
});

test("TC_PM_27 malformed project status updates return HTTP 400", async () => {
  const owner = await createTestUser("pm27");
  const project = await createTestProject(owner, "pm27");
  const fixtures = [
    [{}, "At least one of lifecycleStatus or isPinned must be provided"],
    [{ lifecycleStatus: "IN_PROGRESS" }],
    [{ isPinned: "true" }],
  ];
  for (const [body, message] of fixtures) {
    const response = await projectApi(owner).patch(`/projects/${project.id}/status`).send(body);
    expect(response.status).toBe(400);
    if (message) expect(response.body.message).toBe(message);
  }
});

test("TC_PM_28 TAR.GZ and oversized uploads are rejected", async () => {
  const user = await createTestUser("pm28");
  const unsupported = await validateArchive(user, smallTarGz(), "checkout-service.tar.gz");
  expect(unsupported.status).toBe(400);
  expect(unsupported.body.message).toBe("Only .zip and .rar files are accepted!");

  const oversized = await validateArchive(user, Buffer.alloc(209_715_201), "oversized.zip");
  expect(oversized.status).toBe(400);
});

test("TC_PM_29 a viewer's project ZIP export contains the snapshot source", async () => {
  const owner = await createTestUser("pm29");
  const project = await createTestProject(owner, "pm29");
  await ingestSnapshot(owner, project.id, sourceFiles);
  const viewer = await addProjectMember(project, "VIEWER", "pm29-viewer");

  const response = await bufferResponse(
    projectApi(viewer).get(`/projects/${project.id}/export`).query({ type: "project" }),
  );
  expect(readZip(response.body).getEntry("src/index.js")).not.toBeNull();
});

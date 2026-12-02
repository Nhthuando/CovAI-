import { afterAll, expect, test } from "@jest/globals";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { withProject } from "../../helpers/project-fixtures.mjs";
import { addProjectMember, projectApi } from "../../helpers/project.mjs";

const files = {
  "package.json": '{"name":"qa-chat-context","version":"1.0.0"}',
  "src/calc.js": "export const tax = 2;",
};
const settings = { automaticMemory: false, guidance: "Prefer Jest.", revision: 0 };
const pathFor = (project) => "/projects/" + project.id + "/ai-context";
afterAll(disconnectDb);

test("TC_GEM_15 rejects a snapshot absent from the project", () => withProject("gem15", null,
  async ({ client, project }) => {
    const response = await client.post(pathFor(project) + "/preview")
      .send({ snapshotId: "cm00000000nonexistentsnap99" });
    expect(response.status).toBe(404);
    expect(response.body.message).toBe("Snapshot not found");
  }), 240_000);

test("TC_GEM_17 rejects credentials in context guidance", () => withProject("gem17", null,
  async ({ client, project }) => {
    const response = await client.put(pathFor(project))
      .send({ ...settings, guidance: "password=fixture-secret-123" });
    expect(response.status).toBe(400);
    expect(response.body.message).toBe("guidance: Remove credentials before saving context.");
  }), 240_000);

test("TC_GEM_18 rejects traversal and absolute paths in explorer context", () => withProject("gem18", files,
  async ({ client, project, snapshot }) => {
    for (const [filePath, message] of [
      ["../outside.txt", "Invalid or reserved project path"],
      ["..\\package.json", "Invalid or reserved project path"],
      ["C:/outside.txt", "A project-relative path is required"],
    ]) {
      const response = await client.post(pathFor(project) + "/preview").send({
        snapshotId: snapshot.id, screenContext: { activity: "explorer", filePath },
      });
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: "INVALID_FILE_PATH", message });
    }
  }), 240_000);

test("TC_GEM_21 lets an editor update and normalize context settings", () => withProject("gem21", null,
  async ({ project }) => {
    const editor = await addProjectMember(project, "EDITOR", "gem21-editor");
    const response = await projectApi(editor).put(pathFor(project)).send({
      automaticMemory: true, guidance: "  Prefer Jest.  ", revision: 0,
    });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ automaticMemory: true, guidance: "Prefer Jest.", revision: 1 });
  }), 240_000);

test("TC_GEM_22 rejects a stale settings revision", () => withProject("gem22", null,
  async ({ client, project }) => {
    const db = await getDb();
    await db.aiContextSettings.upsert({
      where: { projectId: project.id },
      create: { projectId: project.id, revision: 1 },
      update: { revision: 1 },
    });
    const response = await client.put(pathFor(project)).send(settings);
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      code: "MEMORY_CHANGED", message: "Settings changed in another tab. Reload before saving.",
    });
  }), 240_000);

test("TC_GEM_23 refuses a viewer's settings update", () => withProject("gem23", null,
  async ({ project }) => {
    const viewer = await addProjectMember(project, "VIEWER", "gem23-viewer");
    const response = await projectApi(viewer).put(pathFor(project)).send(settings);
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ code: "CAPABILITY_DENIED", message: "Your role does not allow this action" });
  }), 240_000);

test("TC_GEM_24 previews the sole source file with coverage", () => withProject("gem24", files,
  async ({ project, snapshot }) => {
    const member = await addProjectMember(project, "VIEWER", "gem24-viewer");
    const db = await getDb();
    await db.coverageFile.create({ data: {
      snapshotId: snapshot.id, filePath: "src/calc.js", linesPct: 0, branchesPct: 0, funcsPct: 0, stmtsPct: 0,
    } });
    const response = await projectApi(member).post(pathFor(project) + "/preview").send({
      snapshotId: snapshot.id, message: "analyze coverage",
    });
    expect(response.status).toBe(200);
    expect(response.body.data.files).toEqual(["src/calc.js"]);
  }), 240_000);

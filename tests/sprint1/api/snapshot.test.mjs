import { afterAll, expect, test } from "@jest/globals";
import { expect as pollExpect } from "@playwright/test";
import { api } from "../../helpers/api.mjs";
import { bufferResponse, rarFiles, readZip, zipFiles } from "../../helpers/archive.mjs";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { createTestProject, createTestUser } from "../../helpers/fixtures.mjs";
import { addProjectMember, ingestSnapshot, projectApi, saveSource, uploadArchive, validateArchive } from "../../helpers/project.mjs";

afterAll(disconnectDb);

const source = "module.exports = 1;";
const version = (n) => `export const version = ${n};`;
const captureBody = { label: "Release 2", message: "Update version constant" };

async function setup(tag) {
  const owner = await createTestUser(tag);
  const project = await createTestProject(owner, tag);
  const client = projectApi(owner);
  const path = `/projects/${project.id}`;
  return { owner, project, client, path, vcs: `${path}/snapshot-vcs` };
}

async function ingestVersion(fixture, number = 1) {
  return ingestSnapshot(fixture.owner, fixture.project.id, { "index.js": version(number) });
}

async function captureVersion(fixture, base, number) {
  const { owner, client, project, vcs } = fixture;
  await saveSource(owner, project.id, base.id, version(number));
  const response = await client.post(`${vcs}/checkpoints`).send({ label: `Release ${number}`, stageAll: true });
  expect(response.status).toBe(201);
  return response.body.data.checkpoint;
}

function treeIds(tree) {
  return (tree ?? []).flatMap((node) => [node.id, ...treeIds(node.children)]);
}

test("TC_SNP_01 ZIP and RAR uploads create a snapshot ID", async () => {
  const owner = await createTestUser("snp01");
  const fixtures = [["zip", zipFiles, 1], ["rar", rarFiles, 2]];
  for (const [extension, build, number] of fixtures) {
    const project = await createTestProject(owner, `snp01-${extension}`);
    const response = await uploadArchive(owner, project.id,
      build({ "index.js": version(number) }), `project.${extension}`);
    expect(response.status).toBe(201);
    expect(response.body.snapshot.id).toMatch(/\S/);
  }
});

test("TC_SNP_02 the archive validator rejects a file one byte above its limit", async () => {
  const user = await createTestUser("snp02");
  const response = await validateArchive(user, Buffer.alloc(209_715_201), "oversize.zip");
  expect(response.status).toBe(400);
});

test("TC_SNP_03 unsupported archive extensions get the matching error", async () => {
  const user = await createTestUser("snp03");
  for (const filename of ["sample.exe", "sample.pdf", "sample.txt", "sample.tar.gz"]) {
    const response = await validateArchive(user, Buffer.from("sample"), filename);
    expect(response.status).toBe(400);
    expect(response.body.message).toBe("Only .zip and .rar files are accepted!");
  }
});

test("TC_SNP_05 an incomplete ZIP is rejected", async () => {
  const { owner, project } = await setup("snp05");
  const response = await uploadArchive(owner, project.id, Buffer.from("504b0304", "hex"), "corrupt.zip");
  expect(response.status).toBe(400);
});

test("TC_SNP_06 a JavaScript archive without package.json is supported", async () => {
  const user = await createTestUser("snp06");
  const response = await validateArchive(user, zipFiles({ "index.js": source }), "source-only.zip");
  expect(response.status).toBe(200);
  expect(response.body.isSupported).toBe(true);
});

test("TC_SNP_07 uploading the same archive twice rejects the duplicate snapshot", async () => {
  const { owner, project } = await setup("snp07");
  const archive = zipFiles({ "index.js": source });
  expect((await uploadArchive(owner, project.id, archive, "v1.zip")).status).toBe(201);

  const response = await uploadArchive(owner, project.id, archive, "v1.zip");
  expect(response.status).toBe(409);
  expect(response.body.message).toBe("Duplicate snapshot already exists");
});

test("TC_SNP_08 viewers receive snapshots in descending creation order", async () => {
  const { project, path } = await setup("snp08");
  const viewer = await addProjectMember(project, "VIEWER", "snp08-viewer");
  const db = await getDb();
  const older = `${project.id}-snap-old`;
  const newer = `${project.id}-snap-new`;
  await db.projectSnapshot.createMany({
    data: [[older, "2026-01-01T10:00:00Z"], [newer, "2026-01-02T10:00:00Z"]]
      .map(([id, date]) => ({
        id, projectId: project.id, source: "ZIP", storagePath: `fixtures/${id}.zip`, createdAt: new Date(date),
      })),
  });

  const response = await projectApi(viewer).get(`${path}/snapshots`);
  expect(response.status).toBe(200);
  expect(response.body.data.map(({ id }) => id)).toEqual([newer, older]);
});

test("TC_SNP_10 the source tree retains the nested monorepo file path", async () => {
  const { owner, project, client, path } = await setup("snp10");
  const file = "packages/frontend/src/components/forms/account/index.js";
  const snapshot = await ingestSnapshot(owner, project.id, {
    "package.json": "{}", [file]: "export const ready = true;",
  }, "monorepo.zip");
  await pollExpect.poll(async () => {
    const response = await client.get(`${path}/tree`).query({ snapshotId: snapshot.id });
    return response.status === 200 ? treeIds(response.body.data) : [];
  }, { timeout: 10_000 }).toContain(file);
});

test("TC_SNP_11 the validator rejects secrets and allows environment templates", async () => {
  const user = await createTestUser("snp11");
  const secrets = [".env", ".env.local", "cert.pem", "dev.key"];
  for (const filename of [...secrets, ".env.example", ".env.sample", ".env.template"]) {
    const response = await validateArchive(user, zipFiles({ "index.js": source, [filename]: "placeholder" }));
    const blocked = secrets.includes(filename);
    expect(response.status).toBe(blocked ? 400 : 200);
    if (blocked) expect(response.body.message).toBe(`Disallowed file detected: ${filename}`);
  }
});

test("TC_SNP_12 a user without membership gets Project not found", async () => {
  const fixture = await setup("snp12");
  await ingestVersion(fixture);
  const outsider = await createTestUser("snp12-outsider");
  const response = await projectApi(outsider).get(`${fixture.path}/snapshots`);
  expect(response.status).toBe(404);
  expect(response.body.message).toBe("Project not found");
});

test("TC_SNP_13 the upload-source route currently returns HTTP 400", async () => {
  const { project, client } = await setup("snp13");
  const response = await client.post("/upload/upload-source").field("projectId", project.id)
    .attach("file", zipFiles({ "index.js": source }), "valid.zip");
  expect(response.status).toBe(400);
});

test("TC_SNP_14 a supported project can contain a nested ZIP", async () => {
  const user = await createTestUser("snp14");
  const inner = zipFiles({ "readme.txt": "hello" });
  const outer = zipFiles({ "index.js": source, "inner.zip": inner });
  expect((await validateArchive(user, outer, "outer.zip")).status).toBe(200);
});

test("TC_SNP_15 archive endpoints report that no file was uploaded", async () => {
  const { client, path } = await setup("snp15");
  for (const endpoint of ["/projects/validate-archive", `${path}/upload-zip`]) {
    const response = await client.post(endpoint).send({});
    expect(response.status).toBe(400);
    expect(response.body.message).toBe("No file uploaded");
  }
});

test("TC_SNP_16 an archive without JS, TS, or package.json is rejected", async () => {
  const user = await createTestUser("snp16");
  const response = await validateArchive(user, zipFiles({ "readme.txt": "hello" }), "notes.zip");
  expect(response.status).toBe(400);
  expect(response.body.message).toBe(
    "Unsupported project. No valid JavaScript/TypeScript source code or package.json found.",
  );
});

test("TC_SNP_18 archive and snapshot routes reject unauthenticated requests", async () => {
  const client = api();
  for (const request of [
    client.post("/projects/validate-archive"),
    client.get("/projects/proj-a/snapshots"),
    client.get("/projects/proj-a/snapshot-vcs/checkpoints"),
    client.post("/upload/upload-source"),
  ]) {
    const response = await request;
    expect(response.status).toBe(401);
    expect(response.body.message).toBe("Token not found!");
  }
});

test("TC_SNP_19 editors and viewers are denied restricted snapshot actions", async () => {
  const fixture = await setup("snp19");
  const { project, path, vcs } = fixture;
  const snapshot = await ingestVersion(fixture);
  const editor = await addProjectMember(project, "EDITOR", "snp19-editor");
  const viewer = await addProjectMember(project, "VIEWER", "snp19-viewer");
  const requests = [
    uploadArchive(editor, project.id, zipFiles({ "index.js": source }), "v1.zip"),
    projectApi(editor).post(`${path}/snapshots/${snapshot.id}/activate`),
    projectApi(editor).post(`${path}/snapshots/${snapshot.id}/restore`),
    projectApi(viewer).post(`${vcs}/checkpoints`).send({ label: "Release 2", stageAll: true }),
  ];
  for (const request of requests) {
    const response = await request;
    expect(response.status).toBe(403);
    expect(response.body.code).toBe("CAPABILITY_DENIED");
  }
});

test("TC_SNP_20 activation rejects a snapshot from a different project", async () => {
  const { owner, client, path } = await setup("snp20-a");
  const other = await createTestProject(owner, "snp20-b");
  const snapshot = await ingestSnapshot(owner, other.id, { "index.js": source });
  const response = await client.post(`${path}/snapshots/${snapshot.id}/activate`);
  expect(response.status).toBe(404);
  expect(response.body.message).toBe("Snapshot not found");
});

test("TC_SNP_21 an editor can create a labeled snapshot after saving a source change", async () => {
  const fixture = await setup("snp21");
  const { project, path } = fixture;
  const snapshot = await ingestVersion(fixture);
  const editor = await addProjectMember(project, "EDITOR", "snp21-editor");
  await saveSource(editor, project.id, snapshot.id, version(2));

  const response = await projectApi(editor).post(`${path}/snapshots`).send(captureBody);
  expect(response.status).toBe(201);
  expect(response.body.data.label).toBe("Release 2");
});

test("TC_SNP_22 activating a snapshot makes it active in the listing", async () => {
  const fixture = await setup("snp22");
  const { client, path } = fixture;
  const first = await ingestVersion(fixture);
  await captureVersion(fixture, first, 2);
  expect((await client.post(`${path}/snapshots/${first.id}/activate`)).status).toBe(200);

  const response = await client.get(`${path}/snapshots`);
  expect(response.body.data.find(({ id }) => id === first.id)?.isActive).toBe(true);
});

test("TC_SNP_23 an editor can capture a labeled checkpoint with stageAll", async () => {
  const fixture = await setup("snp23");
  const { project, vcs } = fixture;
  const snapshot = await ingestVersion(fixture);
  const editor = await addProjectMember(project, "EDITOR", "snp23-editor");
  await saveSource(editor, project.id, snapshot.id, version(2));

  const response = await projectApi(editor).post(`${vcs}/checkpoints`).send({ ...captureBody, stageAll: true });
  expect(response.status).toBe(201);
  expect(response.body.data.checkpoint.label).toBe("Release 2");
});

test("TC_SNP_24 an unpinned inactive checkpoint can be deleted", async () => {
  const fixture = await setup("snp24");
  const { client, vcs } = fixture;
  const old = await ingestVersion(fixture);
  await captureVersion(fixture, old, 2);

  const response = await client.delete(`${vcs}/checkpoints/${old.id}`);
  expect(response.status).toBe(200);
  expect(response.body.data.deleted).toBe(true);
});

test("TC_SNP_25 active, pinned, and branch-head checkpoints cannot be deleted", async () => {
  const fixture = await setup("snp25");
  const { client, vcs } = fixture;
  const pinned = await ingestVersion(fixture);
  const release = await captureVersion(fixture, pinned, 2);
  const active = await captureVersion(fixture, release, 3);
  expect((await client.patch(`${vcs}/checkpoints/${pinned.id}`).send({ isPinned: true })).status).toBe(200);
  expect((await client.post(`${vcs}/branches`)
    .send({ name: "release", fromSnapshotId: release.id, checkout: false })).status).toBe(201);

  const cases = [
    [active, "Cannot delete the currently active checkpoint"],
    [pinned, "Unpin this checkpoint before deleting it"],
    [release, "Cannot delete the latest checkpoint on branch 'release'"],
  ];
  for (const [snapshot, message] of cases) {
    const response = await client.delete(`${vcs}/checkpoints/${snapshot.id}`);
    expect(response.status).toBe(409);
    expect(response.body.message).toBe(message);
  }
}, 240000);

test("TC_SNP_26 a viewer can export the original version from an older checkpoint", async () => {
  const fixture = await setup("snp26");
  const { project, vcs } = fixture;
  const first = await ingestVersion(fixture);
  await captureVersion(fixture, first, 2);
  const viewer = await addProjectMember(project, "VIEWER", "snp26-viewer");

  const response = await bufferResponse(projectApi(viewer).get(`${vcs}/checkpoints/${first.id}/export-zip`));
  expect(response.status).toBe(200);
  expect(readZip(response.body).readAsText("index.js")).toBe(version(1));
});

test("TC_SNP_27 health reports success with a reachable database", async () => {
  const response = await api().get("/health");
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ success: true });
});

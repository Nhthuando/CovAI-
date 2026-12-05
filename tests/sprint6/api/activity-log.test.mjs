import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { api } from "../../helpers/api.mjs";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { createTestProject, createTestUser } from "../../helpers/fixtures.mjs";
import { addProjectMember, projectApi } from "../../helpers/project.mjs";
import { cleanupProject } from "../../helpers/project-fixtures.mjs";
import { eventSeries, ingestActivitySnapshot, seedEvents } from "../fixtures.mjs";

const projects = [];
let owner, editor, viewer, outsider, editorMembership, project, snapshot, client, path;
const notFound = { success: false, code: "PROJECT_NOT_FOUND", message: "Project not found" };

async function createProject(tag) {
  const fixture = await createTestProject(owner, tag);
  projects.push(fixture);
  return fixture;
}

beforeAll(async () => {
  owner = await createTestUser("s6-activity-owner");
  project = await createProject("s6-activity");
  client = projectApi(owner);
  path = "/projects/" + project.id;
  snapshot = await ingestActivitySnapshot(owner, project);
  [editor, viewer, outsider] = await Promise.all([
    addProjectMember(project, "EDITOR", "s6-activity-editor"),
    addProjectMember(project, "VIEWER", "s6-activity-viewer"),
    createTestUser("s6-activity-outsider"),
  ]);
  const db = await getDb();
  editorMembership = await db.projectMember.findUniqueOrThrow({
    where: { projectId_userId: { projectId: project.id, userId: editor.userId } },
  });
  await seedEvents(project, owner, eventSeries(6));
}, 240_000);

afterAll(async () => {
  try {
    await Promise.all(projects.map((fixture) => cleanupProject(owner, fixture.id)));
  } finally {
    await disconnectDb();
  }
}, 180_000);

async function readEvents(query = {}) {
  const { body } = await client.get(path + "/events").query(query).expect(200);
  return body.data;
}

test("TC_ACT_04 a cursor beyond the last event returns an empty page", async () => {
  const response = await client.get(path + "/events").query({ after: 999999, limit: 50 });
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ success: true, data: { events: [], nextSequence: 999999 } });
});

test("TC_ACT_01 creating a file records the actor, snapshot and file payload", async () => {
  const { nextSequence } = await readEvents({ after: 0, limit: 100 });
  await client.post(path + "/files").send({ path: "notes.txt", content: "Sprint 6 check" }).expect(201);
  const { events } = await readEvents({ after: nextSequence });
  const event = events.find(({ type, payload }) => type === "workspace.changed" && payload.path === "notes.txt");
  expect(event).toMatchObject({ actorId: owner.userId, resourceId: snapshot.id });
  expect(event.payload).toEqual({ path: "notes.txt", kind: "CREATE_FILE" });
});

test("TC_ACT_02 project event URLs reject mutation requests", async () => {
  const { events } = await readEvents({ limit: 1 });
  const endpoint = path + "/events";
  const event = endpoint + "/" + events[0].id;
  for (const request of [
    client.post(endpoint).send({}), client.put(event).send({}), client.patch(event).send({}),
    client.delete(event), client.delete(endpoint),
  ]) {
    expect((await request).status).toBe(404);
  }
  const response = await projectApi(viewer).patch(event).send({});
  expect(response.status).toBe(403);
  expect(response.body.code).toBe("CAPABILITY_DENIED");
});

test("TC_ACT_03 concurrent file creations get consecutive event sequences", async () => {
  const { nextSequence: cursor } = await readEvents();
  await Promise.all(["a", "b", "c"].map((name) => client.post(path + "/files")
    .send({ path: "parallel-" + name + ".txt", content: name }).expect(201)));
  const { events } = await readEvents({ after: cursor, limit: 3 });
  expect(events.map(({ sequence }) => sequence)).toEqual([cursor + 1, cursor + 2, cursor + 3]);
});

test("TC_ACT_08 cursor pages return every sequence exactly once in order", async () => {
  const paged = await createProject("s6-activity-pages");
  await seedEvents(paged, owner, eventSeries(105));
  const endpoint = "/projects/" + paged.id + "/events";
  const { body: first } = await client.get(endpoint).expect(200);
  const { body: second } = await client.get(endpoint).query({ after: first.data.nextSequence, limit: 1 }).expect(200);
  const { body: third } = await client.get(endpoint).query({ after: second.data.nextSequence, limit: 100 }).expect(200);
  expect([first, second, third].map(({ data }) => data.events.map(({ sequence }) => sequence))).toEqual([
    Array.from({ length: 100 }, (_, index) => index + 1), [101], [102, 103, 104, 105],
  ]);
});

test("TC_ACT_09 invalid event cursors and limits return the validation error", async () => {
  for (const query of ["after=-1", "after=abc", "after=1.5", "after=9007199254740992",
    "limit=0", "limit=-5", "limit=101", "limit=abc", "limit=1.5"]) {
    const response = await client.get(path + "/events?" + query);
    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      success: false, code: "INVALID_EVENT_CURSOR", message: "Invalid event cursor or limit",
    });
  }
});

test("TC_ACT_13 owners, editors and viewers can read the activity log", async () => {
  for (const user of [owner, editor, viewer]) {
    expect((await projectApi(user).get(path + "/events")).status).toBe(200);
  }
});

test("TC_ACT_14 a nonmember receives the project-not-found response", async () => {
  const response = await projectApi(outsider).get(path + "/events");
  expect(response.status).toBe(404);
  expect(response.body).toEqual(notFound);
});

test("TC_ACT_15 deleting a project removes its recorded events", async () => {
  const disposable = await createProject("s6-activity-delete");
  await seedEvents(disposable, owner, [{}]);
  await client.delete("/projects/" + disposable.id).expect(200);
  const db = await getDb();
  expect(await db.projectEvent.count({ where: { projectId: disposable.id } })).toBe(0);
});

test("TC_ACT_16 the event endpoint requires an access token", async () => {
  const response = await api().get(path + "/events");
  expect(response.status).toBe(401);
  expect(response.body).toEqual({ message: "Token not found!" });
});

test("TC_ACT_17 a nonexistent project returns the project-not-found response", async () => {
  const response = await client.get("/projects/missing-project-s6/events");
  expect(response.status).toBe(404);
  expect(response.body).toEqual(notFound);
});

test("TC_ACT_18 member role changes record the previous and new roles", async () => {
  const { nextSequence } = await readEvents();
  await client.patch(path + "/members/" + editorMembership.id).send({ role: "VIEWER", expectedRevision: 0 }).expect(200);
  const { events } = await readEvents({ after: nextSequence });
  expect(events).toEqual(expect.arrayContaining([expect.objectContaining({
    type: "member.updated", actorId: owner.userId, resourceId: editor.userId,
    payload: expect.objectContaining({
      before: expect.objectContaining({ role: "EDITOR" }),
      after: expect.objectContaining({ role: "VIEWER" }),
    }),
  })]));
});

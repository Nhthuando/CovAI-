import { afterAll, afterEach, beforeAll, expect, test } from "@jest/globals";
import { api } from "../../helpers/api.mjs";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { createTestProject, createTestUser } from "../../helpers/fixtures.mjs";
import { uniqueEmail } from "../../helpers/net.mjs";
import { addProjectMember, projectApi } from "../../helpers/project.mjs";
import { cleanupProject } from "../../helpers/project-fixtures.mjs";
import { seedInvitation } from "../fixtures.mjs";

let owner, project, client, editor, viewer, invitee, outsider, viewerMembership, path;
const denied = "Your role does not allow this action";
const unavailable = "Invitation unavailable for this account";
const invalid = "Invalid request";
const invite = (email, role = "EDITOR", disciplineRole = "DEVELOPER") => ({ email, role, disciplineRole });

function error(response, status, message) {
  expect(response.status).toBe(status);
  expect(response.body.message).toBe(message);
}

beforeAll(async () => {
  owner = await createTestUser("s6-rbac-owner");
  project = await createTestProject(owner, "s6-rbac", "Alpha");
  client = projectApi(owner);
  path = "/projects/" + project.id;
  editor = await addProjectMember(project, "EDITOR", "s6-rbac-editor");
  viewer = await addProjectMember(project, "VIEWER", "s6-rbac-viewer");
  [invitee, outsider] = await Promise.all([
    createTestUser("s6-rbac-invitee"), createTestUser("s6-rbac-outsider"),
  ]);
  const db = await getDb();
  viewerMembership = await db.projectMember.update({
    where: { projectId_userId: { projectId: project.id, userId: viewer.userId } },
    data: { disciplineRole: "TESTER" },
  });
}, 180_000);

afterEach(async () => {
  if (!project) return;
  const db = await getDb();
  await db.projectInvitation.deleteMany({ where: {
    projectId: project.id, invitedByUserId: owner.userId, canonicalEmail: { startsWith: "qa-auto-" },
  } });
});

afterAll(async () => {
  try {
    if (project) await cleanupProject(owner, project.id);
  } finally {
    await disconnectDb();
  }
}, 180_000);

test("TC_RBAC_04 resending invalidates the original token", async () => {
  const created = await client.post(path + "/invitations").send(invite(invitee.email)).expect(201);
  const { token } = await seedInvitation({ project, owner, invitee, invitation: created.body.data });
  const listed = await client.get(path + "/invitations").expect(200);
  const { id, revision } = listed.body.data.invitations.find((row) => row.email === invitee.email);
  await client.post(path + "/invitations/" + id + "/resend").send({ expectedRevision: revision }).expect(200);
  error(await projectApi(invitee).post("/invitations/inspect").send({ token }), 404, unavailable);
});

test("TC_RBAC_05 viewer cannot create an invitation", async () => {
  error(await projectApi(viewer).post(path + "/invitations").send(invite(uniqueEmail("s6-newcomer"))), 403, denied);
});

test("TC_RBAC_06 editor cannot remove a member", async () => {
  error(await projectApi(editor).delete(path + "/members/" + viewerMembership.id).set("If-Match", "0"), 403, denied);
});

test("TC_RBAC_07 removed member loses access with the same token", async () => {
  const member = await addProjectMember(project, "VIEWER", "s6-rbac-remove");
  const db = await getDb();
  const membership = await db.projectMember.findUniqueOrThrow({
    where: { projectId_userId: { projectId: project.id, userId: member.userId } },
  });
  await client.delete(path + "/members/" + membership.id).set("If-Match", "0").expect(200);
  error(await projectApi(member).get(path + "/access"), 404, "Project not found");
});

test("TC_RBAC_08 owner cannot leave the project", async () => {
  error(await client.post(path + "/leave"), 403, "Project owner cannot leave or change their own role");
});

test("TC_RBAC_09 creation returns a normalized pending invitation", async () => {
  const email = uniqueEmail("s6-normalize");
  const response = await client.post(path + "/invitations").send({ email: " " + email.toUpperCase() + " ", role: "VIEWER" });
  expect(response.status).toBe(201);
  expect(response.body.data).toMatchObject({ email, role: "VIEWER", disciplineRole: null, status: "PENDING" });
});

test("TC_RBAC_10 invitation body and email length validation", async () => {
  const base = invite(uniqueEmail("s6-body"));
  const local = "qa-auto-" + "a".repeat(56);
  const longEmail = (length) => local + "@" + ["b".repeat(63), "c".repeat(63), "d".repeat(length), "example", "com"].join(".");
  for (const body of [
    { ...base, email: undefined }, { ...base, email: "qa" }, { ...base, role: undefined },
    { ...base, role: "OWNER" }, { ...base, disciplineRole: "DESIGNER" }, { ...base, extra: true },
    { ...base, email: longEmail(50) },
  ]) {
    error(await client.post(path + "/invitations").send(body), 400, invalid);
  }
  expect((await client.post(path + "/invitations").send({ ...base, email: longEmail(49) })).status).toBe(201);
});

test("TC_RBAC_11 conflicting invitations return their respective errors", async () => {
  const email = uniqueEmail("s6-conflict");
  const key = "invite-qa-1";
  await client.post(path + "/invitations").set("Idempotency-Key", key).send({ email, role: "VIEWER" }).expect(201);
  for (const [body, message, idempotencyKey] of [
    [{ email: editor.email, role: "VIEWER" }, "This account is already a project member"],
    [{ email: email.toUpperCase(), role: "VIEWER" }, "An invitation is already pending for this email"],
    [{ email, role: "EDITOR" }, "Request ID reused with different invitation", key],
  ]) {
    const request = client.post(path + "/invitations");
    if (idempotencyKey) request.set("Idempotency-Key", idempotencyKey);
    error(await request.send(body), 409, message);
  }
});

test("TC_RBAC_12 only the current pending invitation is listed", async () => {
  await seedInvitation({ project, owner, invitee });
  await seedInvitation({ project, owner, invitee: outsider, status: "REVOKED" });
  const response = await client.get(path + "/invitations");
  expect(response.status).toBe(200);
  expect(response.body.data.invitations.map(({ email }) => email)).toEqual([invitee.email]);
});

test("TC_RBAC_15 invitation actions reject another recipient and an unknown token", async () => {
  const { token } = await seedInvitation({ project, owner, invitee });
  for (const action of ["inspect", "accept", "decline"]) {
    const endpoint = "/invitations/" + action;
    error(await projectApi(outsider).post(endpoint).send({ token }), 404, unavailable);
    error(await projectApi(invitee).post(endpoint).send({ token: "0".repeat(64) }), 404, unavailable);
  }
});

test("TC_RBAC_16 acceptance grants the assigned access and discipline", async () => {
  const recipient = await createTestUser("s6-rbac-accept");
  const { token } = await seedInvitation({ project, owner, invitee: recipient });
  const recipientClient = projectApi(recipient);
  await recipientClient.post("/invitations/accept").send({ token }).expect(200);
  const response = await recipientClient.get(path + "/access");
  expect(response.status).toBe(200);
  expect(response.body.data).toMatchObject({ role: "EDITOR", disciplineRole: "DEVELOPER" });
});

test("TC_RBAC_17 declining prevents a later acceptance", async () => {
  const { token } = await seedInvitation({ project, owner, invitee });
  const recipient = projectApi(invitee);
  await recipient.post("/invitations/decline").send({ token }).expect(200);
  error(await recipient.post("/invitations/accept").send({ token }), 410, "Invitation is no longer available");
});

test("TC_RBAC_18 access returns exactly the capabilities for each role", async () => {
  const read = ["project.read", "project.export", "members.read"];
  const edit = ["files.write", "vcs.local", "tests.run", "ai.use", "memory.write", "chat.write"];
  const manage = ["evidence.approve", "chat.delete", "members.manage", "integrations.write", "snapshot.restore",
    "project.delete", "project.lifecycle.manage"];
  for (const [user, capabilities] of [[owner, [...read, ...edit, ...manage]], [editor, [...read, ...edit]], [viewer, read]]) {
    const response = await projectApi(user).get(path + "/access");
    expect(response.status).toBe(200);
    expect([...response.body.data.capabilities].sort()).toEqual([...capabilities].sort());
  }
});

test("TC_RBAC_19 editor cannot delete the project", async () => {
  error(await projectApi(editor).delete(path), 403, denied);
});

test("TC_RBAC_20 viewer can page through the member directory", async () => {
  const directory = projectApi(viewer);
  const first = await directory.get(path + "/members").query({ limit: 1 });
  expect(first.status).toBe(200);
  expect(first.body.data.members.map(({ user }) => user.email)).toEqual([owner.email]);
  const second = await directory.get(path + "/members").query({ limit: 1, cursor: first.body.data.nextCursor });
  expect(second.status).toBe(200);
  expect(second.body.data.members.map(({ user }) => user.email)).toEqual([editor.email]);
});

test("TC_RBAC_21 member updates validate role, discipline and revision", async () => {
  const endpoint = path + "/members/" + viewerMembership.id;
  for (const body of [
    { expectedRevision: 0 }, { role: "OWNER", expectedRevision: 0 }, { disciplineRole: "DESIGNER", expectedRevision: 0 },
    { role: "EDITOR" }, { role: "EDITOR", expectedRevision: -1 }, { role: "EDITOR", expectedRevision: 0.5 },
    { role: "EDITOR", expectedRevision: "0" }, { role: "EDITOR", expectedRevision: 0, extra: true },
  ]) {
    error(await client.patch(endpoint).send(body), 400, invalid);
  }
  expect((await client.patch(endpoint).send({ disciplineRole: null, expectedRevision: 0 })).status).toBe(200);
});

test("TC_RBAC_23 project access and invitation inspection require authentication", async () => {
  error(await api().get(path + "/access"), 401, "Token not found!");
  error(await api().post("/invitations/inspect").send({ token: "a".repeat(64) }), 401, "Token not found!");
});

import { createHash, randomBytes } from "node:crypto";
import { expect } from "@playwright/test";
import { zipFiles } from "../helpers/archive.mjs";
import { getDb } from "../helpers/db.mjs";
import { projectApi, uploadArchive } from "../helpers/project.mjs";

export async function ingestActivitySnapshot(owner, project) {
  const files = {
    "package.json": '{"name":"qa-auto-s6-activity","version":"1.0.0"}',
    "index.js": "export const fixture = true;",
  };
  const { body } = await uploadArchive(owner, project.id, zipFiles(files)).expect(201);
  await expect.poll(async () => {
    const { body: job } = await projectApi(owner).get("/job/" + body.job.id).query({ summary: "true" });
    return job.job?.status;
  }, { timeout: 180_000 }).toBe("SUCCESS");
  return body.snapshot;
}

export async function seedInvitation({ project, owner, invitee, role = "EDITOR", disciplineRole = "DEVELOPER", status = "PENDING", invitation }) {
  if (!owner.email.startsWith("qa-auto-") || !/^qa-auto-[^@]+@example\.com$/.test(invitee.email)) {
    throw new Error("Invitation fixtures require QA accounts.");
  }
  if (invitation?.token) return { id: invitation.id, token: invitation.token };
  const token = randomBytes(32).toString("hex");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const db = await getDb();
  const row = invitation
    ? await db.projectInvitation.update({
      where: { id: invitation.id, projectId: project.id, canonicalEmail: invitee.email, invitedByUserId: owner.userId },
      data: { tokenHash },
    })
    : await db.projectInvitation.create({
      data: {
        projectId: project.id, invitedByUserId: owner.userId, canonicalEmail: invitee.email,
        tokenHash, role, disciplineRole, status, expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
  return { id: row.id, token };
}

export async function seedEvents(project, owner, events) {
  const db = await getDb();
  const start = Date.now() - events.length * 1_000;
  const operations = [
    db.project.update({ where: { id: project.id, ownerId: owner.userId }, data: { eventSequence: events.length } }),
    db.projectEvent.deleteMany({ where: { projectId: project.id } }),
  ];
  if (events.length) {
    operations.push(db.projectEvent.createMany({
      data: events.map((event, index) => ({
        projectId: project.id, actorId: owner.userId, sequence: index + 1,
        type: "workspace.changed", payload: {}, createdAt: new Date(start + index * 1_000), ...event,
      })),
    }));
  }
  await db.$transaction(operations);
}

export const eventSeries = (count) => Array.from({ length: count }, (_, index) => ({
  payload: { message: "Event " + String(index + 1).padStart(3, "0") },
}));

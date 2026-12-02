import { expect } from "@playwright/test";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { createTestProject, createTestUser } from "../../helpers/fixtures.mjs";
import { uniqueEmail } from "../../helpers/net.mjs";
import { addProjectMember } from "../../helpers/project.mjs";
import { cleanupProject } from "../../helpers/project-fixtures.mjs";
import { newIsolatedPage, test } from "../../helpers/ui.mjs";
import { seedInvitation } from "../fixtures.mjs";
import { click, loaded, signIn } from "./support.mjs";

test.describe.configure({ timeout: 300_000 });

let owner, project, devon, editor, vera, leaving, recipient;
const membersPath = () => "/main-editor?projectId=" + encodeURIComponent(project.id) + "&tab=settings&setting=members";
const panel = (page) => page.getByRole("region", { name: "Members and access settings" });
const table = (page) => panel(page).getByRole("table", { name: "Project members" });
const inviteForm = (page) => panel(page).getByRole("region", { name: "Invite a collaborator" });

test.beforeAll(async () => {
  owner = await createTestUser("s6-ui-rbac-owner");
  project = await createTestProject(owner, "s6-ui-rbac", "Alpha");
  [devon, editor, vera, leaving, recipient] = await Promise.all([
    createTestUser("s6-ui-devon", { name: "Devon" }),
    addProjectMember(project, "EDITOR", "s6-ui-editor"),
    addProjectMember(project, "VIEWER", "s6-ui-vera"),
    addProjectMember(project, "EDITOR", "s6-ui-leaving"),
    createTestUser("s6-ui-invitee"),
  ]);
  const db = await getDb();
  await db.projectMember.create({
    data: { projectId: project.id, userId: devon.userId, role: "VIEWER", disciplineRole: "TESTER" },
  });
});

test.afterEach(async () => {
  if (!project) return;
  const db = await getDb();
  await db.projectInvitation.deleteMany({ where: {
    projectId: project.id, invitedByUserId: owner.userId, canonicalEmail: { startsWith: "qa-auto-" },
  } });
});

test.afterAll(async () => {
  try {
    if (project) await cleanupProject(owner, project.id);
  } finally {
    await disconnectDb();
  }
});

async function openMembers(page, user) {
  await signIn(page, user);
  await page.goto(membersPath());
  await expect(table(page)).toBeVisible(loaded);
}

test("TC_RBAC_01 owner can submit an invitation", async ({ page }) => {
  await openMembers(page, owner);
  const form = inviteForm(page);
  await form.getByRole("textbox", { name: "Email address" }).fill(uniqueEmail("s6-ui-invite"));
  await form.getByRole("combobox", { name: "Role", exact: true }).selectOption({ label: "Developer" });
  await form.getByRole("combobox", { name: "Access", exact: true }).selectOption({ label: "Edit" });
  await click(form.getByRole("button", { name: "Send invitation", exact: true }));
  await expect(page.getByText("Invitation created", { exact: true })).toBeVisible(loaded);
});

test("TC_RBAC_02 accepting an invitation opens project member settings", async ({ page }) => {
  const invitee = await createTestUser("s6-ui-accept");
  const { token } = await seedInvitation({ owner, project, invitee });
  await signIn(page, invitee);
  await page.goto("/invitations/" + token);
  await click(page.getByRole("button", { name: "Accept invitation", exact: true }));
  await expect(page).toHaveURL(membersPath(), loaded);
});

test("TC_RBAC_03 owner can change Devon's access to Edit", async ({ page }) => {
  await openMembers(page, owner);
  const row = table(page).getByRole("row").filter({ hasText: devon.email });
  await click(row.getByRole("button", { name: "Manage Devon", exact: true }));
  await click(page.getByRole("menu", { name: "Manage member" }).getByRole("menuitem", { name: "Change to Edit" }));
  await expect(row.locator('td[data-label="Access"]')).toHaveText("Edit", loaded);
});

test("TC_RBAC_13 a revoked invitation shows the revoked alert", async ({ page, browser }) => {
  const { token } = await seedInvitation({ owner, project, invitee: recipient });
  const isolated = await newIsolatedPage(browser);
  try {
    await signIn(isolated.page, recipient);
    await openMembers(page, owner);
    await click(panel(page).getByRole("tab", { name: "Pending invitations (1)", exact: true }));
    const invitation = panel(page).locator("#members-panel-pending").getByRole("article").filter({ hasText: recipient.email });
    await click(invitation.getByRole("button", { name: "Revoke invitation", exact: true }));
    await click(page.getByRole("dialog", { name: "Revoke invitation" }).getByRole("button", { name: "Revoke invitation", exact: true }));
    await expect(invitation).toHaveCount(0, loaded);
    await isolated.page.goto("/invitations/" + token);
    await expect(isolated.page.getByRole("alert").filter({ hasText: "Invitation was revoked" }))
      .toHaveText("Invitation was revoked", loaded);
  } finally {
    await isolated.context.close();
  }
});

test("TC_RBAC_14 invitation page shows the assigned project access", async ({ page }) => {
  const { token } = await seedInvitation({ owner, project, invitee: recipient });
  await signIn(page, recipient);
  await page.goto("/invitations/" + token);
  await expect(page.getByText("You have been invited to Alpha as Developer with Edit access.", { exact: true }))
    .toBeVisible(loaded);
});

test("TC_RBAC_22 non-owner can leave from member settings", async ({ page }) => {
  await openMembers(page, leaving);
  await click(panel(page).getByRole("button", { name: "Leave project", exact: true }));
  await click(page.getByRole("dialog", { name: "Leave project" }).getByRole("button", { name: "Leave project", exact: true }));
  await expect(page).toHaveURL((url) => url.pathname === "/projects", loaded);
});

test("TC_RBAC_24 editors and viewers do not see the invitation form", async ({ page, browser }) => {
  await openMembers(page, editor);
  await expect(inviteForm(page)).toHaveCount(0, loaded);
  const isolated = await newIsolatedPage(browser);
  try {
    await openMembers(isolated.page, vera);
    await expect(inviteForm(isolated.page)).toHaveCount(0, loaded);
  } finally {
    await isolated.context.close();
  }
});

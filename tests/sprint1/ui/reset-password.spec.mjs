import { expect } from "@playwright/test";
import { api, registerUser } from "../../helpers/api.mjs";
import { disconnectDb, seedResetToken } from "../../helpers/db.mjs";
import { createTestUser } from "../../helpers/fixtures.mjs";
import { uniqueEmail } from "../../helpers/net.mjs";
import { dismissTours, test, uiLogin } from "../../helpers/ui.mjs";

const newPassword = "NewP@ssw0rd2026!";
const oldPassword = "OldP@ssw0rd2025!";
const fixturePath = "/reset-password?token=fixture-token";

test.afterAll(disconnectDb);

async function submitValidReset(page, tag) {
  const { email } = await createTestUser(tag, { password: oldPassword });
  const token = await seedResetToken(email);
  await page.goto(`/reset-password?token=${token}`);
  await fillPasswords(page, newPassword);
  await submitReset(page);
}

async function resetTestAccount(tag) {
  const { email } = await createTestUser(tag, { password: oldPassword });
  const token = await seedResetToken(email);
  const response = await api().post(`/auth/resetPassword/${token}`).send({ newPassword });
  expect(response.status).toBe(200);
  return email;
}

async function fillPasswords(page, password, confirmation = password) {
  await page.locator("#new-password").fill(password);
  await page.locator("#confirm-new-password").fill(confirmation);
}

function submitReset(page) {
  return page.getByRole("button", { name: "Update password", exact: true }).click();
}

test("TC_RP_01 a valid reset submission shows Password updated", async ({ page }) => {
  await submitValidReset(page, "rp01");
  await expect(page.getByRole("heading", { name: "Password updated", exact: true })).toBeVisible();
});

test("TC_RP_02 the reset form rejects passwords shorter than eight characters", async ({ page }) => {
  for (const password of ["", "Ab1@xyz"]) {
    await page.goto(fixturePath);
    await fillPasswords(page, password);
    await submitReset(page);
    await expect(page.getByText("Password must be at least 8 characters", { exact: true })).toBeVisible();
  }
});

test("TC_RP_03 the reset form rejects a URL without a token", async ({ page }) => {
  await page.goto("/reset-password");
  await fillPasswords(page, newPassword);
  await submitReset(page);
  await expect(page.getByText(
    "Invalid or missing reset token. Please request a new link.",
    { exact: true },
  )).toBeVisible();
});

test("TC_RP_05 the reset form rejects a mismatched confirmation", async ({ page }) => {
  for (const confirmation of ["", "DifferentP@ss2026!"]) {
    await page.goto(fixturePath);
    await fillPasswords(page, newPassword, confirmation);
    await submitReset(page);
    await expect(page.getByText("Passwords do not match", { exact: true })).toBeVisible();
  }
});

test("TC_RP_08 sign-in rejects the old password after a reset", async ({ page }) => {
  await uiLogin(page, await resetTestAccount("rp08"), oldPassword);
  await expect(page.getByRole("alert")
    .getByText("Incorrect email or password", { exact: true })).toBeVisible();
});

test("TC_RP_09 sign-in accepts the new password after a reset", async ({ page }) => {
  await dismissTours(page);
  await uiLogin(page, await resetTestAccount("rp09"), newPassword);
  await expect(page).toHaveURL((url) => url.pathname === "/projects");
});

test("TC_RP_13 the visibility toggle reveals both reset passwords", async ({ page }) => {
  await page.goto(fixturePath);
  await fillPasswords(page, newPassword);
  await page.getByRole("button", { name: "Show password", exact: true }).click();

  for (const selector of ["#new-password", "#confirm-new-password"]) {
    await expect(page.locator(selector)).toHaveAttribute("type", "text");
  }
});

test("TC_RP_16 the reset page redirects signed-in users", async ({ page }) => {
  const email = uniqueEmail("rp16");
  expect((await registerUser({ name: "Reset Fixture", email, password: newPassword })).status).toBe(201);
  await dismissTours(page);
  await uiLogin(page, email, newPassword);
  await page.waitForURL((url) => url.pathname === "/projects");

  await page.goto(fixturePath);
  await expect(page).toHaveURL((url) => url.pathname === "/projects");
});

test("TC_RP_18 Proceed to sign in opens the login page", async ({ page }) => {
  await submitValidReset(page, "rp18");
  await page.getByRole("button", { name: "Proceed to sign in", exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === "/login");
});

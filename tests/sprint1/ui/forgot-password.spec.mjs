import { expect } from "@playwright/test";
import { uniqueEmail } from "../../helpers/net.mjs";
import { test } from "../../helpers/ui.mjs";

async function openRecovery(page) {
  await page.goto("/login");
  await page.getByRole("button", { name: "Forgot password?", exact: true }).click();
}

async function sendResetLink(page, email) {
  await page.locator("#forgot-email").fill(email);
  await page.getByRole("button", { name: "Send reset link", exact: true }).click();
}

test("TC_FP_03 blank recovery email shows the required message", async ({ page }) => {
  await openRecovery(page);
  await sendResetLink(page, "");
  await expect(page.getByText("Email is required", { exact: true })).toBeVisible();
});

test("TC_FP_04 malformed recovery email shows the format message", async ({ page }) => {
  for (const email of ["thuan@gmail", "thuan example.com"]) {
    await openRecovery(page);
    await sendResetLink(page, email);
    await expect(page.getByText("Please enter a valid email address", { exact: true })).toBeVisible();
  }
});

test("TC_FP_11 Forgot password opens the recovery form on login", async ({ page }) => {
  await openRecovery(page);
  await expect(page).toHaveURL((url) => url.pathname === "/login");
  await expect(page.getByRole("heading", { name: "Reset your password", exact: true })).toBeVisible();
});

test("TC_FP_13 recovery confirmation displays the submitted email", async ({ page }) => {
  const email = uniqueEmail("fp13");
  await openRecovery(page);
  await sendResetLink(page, email);
  await expect(page.getByText(
    `If an account exists for ${email}, you will receive password reset instructions shortly.`,
    { exact: true },
  )).toBeVisible();
});

test("TC_FP_14 both recovery return buttons reopen sign-in", async ({ page }) => {
  for (const label of ["Back to sign in", "Return to sign in"]) {
    await openRecovery(page);
    if (label === "Return to sign in") await sendResetLink(page, uniqueEmail("fp14"));
    await page.getByRole("button", { name: label, exact: true }).click();
    await expect(page).toHaveURL((url) => url.pathname === "/login");
    await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible();
  }
});

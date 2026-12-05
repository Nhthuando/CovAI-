import { expect } from "@playwright/test";
import { dismissTours, uiLogin } from "../../helpers/ui.mjs";

export const timeout = { timeout: 20_000 };

export async function click(locator) {
  await expect(locator).toBeEnabled(timeout);
  await locator.click();
}

export async function login(page, user) {
  await dismissTours(page);
  await uiLogin(page, user.email, user.password);
  await expect(page).toHaveURL((url) => url.pathname === "/projects", timeout);
}

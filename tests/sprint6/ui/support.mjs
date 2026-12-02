import { expect } from "@playwright/test";
import { dismissTours, uiLogin } from "../../helpers/ui.mjs";

export const loaded = { timeout: 20_000 };

export async function click(locator) {
  await expect(locator).toBeEnabled(loaded);
  await locator.click();
}

export async function signIn(page, user) {
  await dismissTours(page);
  await uiLogin(page, user.email, user.password);
  await expect(page).toHaveURL(/\/projects(?:\?|$)/, loaded);
}

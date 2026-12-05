import { expect } from "@playwright/test";
import { registerUser } from "../../helpers/api.mjs";
import { uniqueEmail } from "../../helpers/net.mjs";
import { dismissTours, test, uiLogin } from "../../helpers/ui.mjs";

async function createAccount(tag, password = "password123") {
  const email = uniqueEmail(tag);
  const result = await registerUser({ name: "Login Fixture", email, password });
  expect(result.status).toBe(201);
  return { email, password };
}

function signInButton(page) {
  return page.locator("#auth-submit-btn");
}

test("TC_LOG_01 valid email sign-in opens the projects page", async ({ page }) => {
  const { email, password } = await createAccount("log01");
  await dismissTours(page);
  await uiLogin(page, email, password);
  await expect(page).toHaveURL((url) => url.pathname === "/projects");
});

test("TC_LOG_02 a blank form sends no login request", async ({ page }) => {
  await page.goto("/login");
  const loginRequests = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/auth/login") {
      loginRequests.push(request);
    }
  });

  await signInButton(page).click();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  expect(loginRequests).toHaveLength(0);
});

test("TC_LOG_03 a blank password shows its required error", async ({ page }) => {
  await page.goto("/login");
  await page.locator("#auth-email").fill(uniqueEmail("log03"));
  await signInButton(page).click();

  const field = page.locator("#auth-password").locator("xpath=../..");
  await expect(field.getByText("Password is required", { exact: true })).toBeVisible();
});

test("TC_LOG_04 a blank email shows its required error", async ({ page }) => {
  await page.goto("/login");
  await page.locator("#auth-password").fill("password123");
  await signInButton(page).click();

  const field = page.locator("#auth-email").locator("xpath=../..");
  await expect(field.getByText("Email is required", { exact: true })).toBeVisible();
});

test("TC_LOG_05 malformed emails show the email format error", async ({ page }) => {
  for (const email of ["Phucgmail.com", "phuc@gmail"]) {
    await uiLogin(page, email, "password123");
    const field = page.locator("#auth-email").locator("xpath=../..");
    await expect(field.getByText("Please enter a valid email address", { exact: true })).toBeVisible();
  }
});

test("TC_LOG_07 wrong passwords show the generic credential error", async ({ page }) => {
  const { email } = await createAccount("log07", "Password123");
  for (const password of ["WrongPassword123!", "password123", "x"]) {
    await uiLogin(page, email, password);
    const alert = page.getByRole("alert");
    await expect(alert.getByText("Incorrect email or password", { exact: true })).toBeVisible();
  }
});

// MANUAL: Sign in on GitHub with the linked QA account, grant consent if prompted, and verify /projects.
test.skip("TC_LOG_12 a linked GitHub account opens the projects page", () => {});

// MANUAL: Authorize with a GitHub test account whose verified email matches an unlinked CovAI password account, then check the linking heading.
test.skip("TC_LOG_14 a matching GitHub email prompts for account linking", () => {});

test("TC_LOG_18 the login route redirects an authenticated user to projects", async ({ page }) => {
  const { email, password } = await createAccount("log18");
  await dismissTours(page);
  await uiLogin(page, email, password);
  await page.waitForURL((url) => url.pathname === "/projects");

  await page.goto("/login");
  await expect(page).toHaveURL((url) => url.pathname === "/projects");
});

test("TC_LOG_20 cancelled GitHub sign-in shows the login failure screen", async ({ page }) => {
  await page.goto("/auth/github/callback?error=access_denied");
  await expect(page.getByRole("heading", { name: "GitHub Login Failed", exact: true })).toBeVisible();
});

test("TC_LOG_23 the visibility control reveals the password", async ({ page }) => {
  await page.goto("/login");
  const password = page.locator("#auth-password");
  await password.fill("password123");
  await page.getByRole("button", { name: "Show password", exact: true }).click();
  await expect(password).toHaveAttribute("type", "text");
});

test("TC_LOG_24 login links open their destinations", async ({ page }) => {
  for (const [label, path] of [["Create account", "/register"], ["Back to home", "/"]]) {
    await page.goto("/login");
    await page.getByRole("link", { name: label, exact: true }).click();
    await expect(page).toHaveURL((url) => url.pathname === path);
  }
});

test("TC_LOG_29 Continue with GitHub opens the authorization URL", async ({ page }) => {
  await page.goto("/login");
  const clientOrigin = new URL(page.url()).origin;
  const isMainNavigation = (request) =>
    request.isNavigationRequest() && request.frame() === page.mainFrame();

  await page.route((url) => url.origin !== clientOrigin, async (route) => {
    if (isMainNavigation(route.request())) {
      await route.fulfill({ status: 200, contentType: "text/html", body: "" });
    } else {
      await route.continue();
    }
  });

  const [request] = await Promise.all([
    page.waitForRequest(isMainNavigation),
    page.getByRole("button", { name: "Continue with GitHub", exact: true }).click(),
  ]);
  const destination = new URL(request.url());
  destination.search = "";
  expect(destination.href).toBe("https://github.com/login/oauth/authorize");
});

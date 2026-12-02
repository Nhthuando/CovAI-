import { expect } from "@playwright/test";
import { uniqueEmail } from "../../helpers/net.mjs";
import { dismissTours, test } from "../../helpers/ui.mjs";

const fields = {
  name: "#auth-name",
  email: "#auth-email",
  password: "#auth-password",
  confirm: "#auth-confirm",
};

function createAccountButton(page) {
  return page.locator("#auth-submit-btn");
}

async function fillRegistration(page, tag, overrides = {}) {
  const credentials = {
    name: "Huynh Dinh",
    email: uniqueEmail(tag),
    password: "P@ssword123",
    confirm: "P@ssword123",
    ...overrides,
  };

  await page.goto("/register");
  for (const [name, selector] of Object.entries(fields)) {
    await page.locator(selector).fill(credentials[name]);
  }
}

async function expectFieldError(page, name, message) {
  const field = page.locator(fields[name]).locator("xpath=../..");
  await expect(field.getByText(message, { exact: true })).toBeVisible();
}

test("TC_REG_01 registration opens the project list", async ({ page }) => {
  await dismissTours(page);
  await fillRegistration(page, "reg01");
  await createAccountButton(page).click();
  await expect(page).toHaveURL((url) => url.pathname === "/projects");
});

test("TC_REG_02 registration requires a password", async ({ page }) => {
  await fillRegistration(page, "reg02", { password: "", confirm: "" });
  await createAccountButton(page).click();
  await expectFieldError(page, "password", "Password is required");
});

test("TC_REG_03 whitespace-only name and email are treated as empty", async ({ page }) => {
  const fixtures = [["name", "Full name is required"], ["email", "Email is required"]];
  for (const [field, message] of fixtures) {
    await fillRegistration(page, "reg03", { [field]: "   " });
    await createAccountButton(page).click();
    await expectFieldError(page, field, message);
  }
});

test("TC_REG_04 registration shows the name length error", async ({ page }) => {
  await fillRegistration(page, "reg04", { name: "A".repeat(101) });
  await createAccountButton(page).click();
  await expectFieldError(page, "name", "Name must not exceed 100 characters");
});

test("TC_REG_05 registration shows the invalid email error", async ({ page }) => {
  const emails = ["plainaddress", "@missingusername.com", "user@.com.my", "user@domain"];
  for (const email of emails) {
    await fillRegistration(page, "reg05", { name: "John Doe", email });
    await createAccountButton(page).click();
    await expectFieldError(page, "email", "Please enter a valid email address");
  }
});

test("TC_REG_07 registration rejects a seven-character password", async ({ page }) => {
  await fillRegistration(page, "reg07", {
    name: "Bob Smith",
    password: "Pass12!",
    confirm: "Pass12!",
  });
  await createAccountButton(page).click();
  await expectFieldError(page, "password", "Password must be at least 8 characters");
});

test("TC_REG_08 registration shows the password mismatch error", async ({ page }) => {
  await fillRegistration(page, "reg08", {
    name: "Sarah Connor",
    confirm: "DifferentP@ss456",
  });
  await createAccountButton(page).click();
  await expectFieldError(page, "confirm", "Passwords do not match");
});

test("TC_REG_09 visibility toggles in either password field", async ({ page }) => {
  await page.goto("/register");

  for (const selector of [fields.password, fields.confirm]) {
    const input = page.locator(selector);
    const field = input.locator("xpath=..");
    await input.fill("SecretPassword123");
    await expect(input).toHaveAttribute("type", "password");

    await field.getByRole("button", { name: "Show password", exact: true }).click();
    await expect(input).toHaveAttribute("type", "text");

    await field.getByRole("button", { name: "Hide password", exact: true }).click();
    await expect(input).toHaveAttribute("type", "password");
  }
});

test("TC_REG_10 Sign in opens the login page from registration", async ({ page }) => {
  await page.goto("/register");
  await page.getByRole("link", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === "/login");
});

// MANUAL: Authorize CovAI with a GitHub test account whose verified email is unused in CovAI, then verify /projects.
test.skip("TC_REG_11 a new GitHub user enters CovAI through registration", () => {});

test("TC_REG_12 repeated clicks send one pending registration request", async ({ page }) => {
  await fillRegistration(page, "reg12", { name: "Rapid Submit" });
  const isRegistration = (request) =>
    request.method() === "POST" && new URL(request.url()).pathname === "/api/auth/register";
  const requests = [];
  page.on("request", (request) => {
    if (isRegistration(request)) requests.push(request);
  });

  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  await page.route("**/api/auth/register", async (route) => {
    if (isRegistration(route.request())) await hold;
    await route.continue();
  });

  const button = createAccountButton(page);
  await button.scrollIntoViewIfNeeded();
  const { x, y, width, height } = await button.boundingBox();
  const click = () => page.mouse.click(x + width / 2, y + height / 2);

  try {
    const [firstRequest] = await Promise.all([page.waitForRequest(isRegistration), click()]);
    const [response] = await Promise.all([
      page.waitForResponse((candidate) => candidate.request() === firstRequest),
      click().finally(release),
    ]);
    await response.finished();
    expect(requests).toHaveLength(1);
  } finally {
    release();
  }
});

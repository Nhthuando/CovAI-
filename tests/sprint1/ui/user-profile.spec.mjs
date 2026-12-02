import { expect } from "@playwright/test";
import { api, authHeader } from "../../helpers/api.mjs";
import { createTestProject, createTestUser } from "../../helpers/fixtures.mjs";
import { dismissTours, test, uiLogin } from "../../helpers/ui.mjs";

function fullName(page) {
  return page.locator("#profile-name");
}

function avatarArea(page) {
  return page.locator("#avatar-upload").locator("xpath=..");
}

function saveChanges(page) {
  return page.getByRole("button", { name: "Save Changes", exact: true }).click();
}

async function openProfile(page, tag, { name = "Alex Doe", avatarUrl } = {}) {
  const user = await createTestUser(tag, { name });
  const project = await createTestProject(user, tag);
  if (avatarUrl) {
    const response = await api().patch("/users/me").set(authHeader(user.accessToken)).send({ avatarUrl });
    expect(response.status).toBe(200);
  }
  await dismissTours(page);
  await uiLogin(page, user.email, user.password);
  await page.waitForURL((url) => url.pathname === "/projects");
  await page.goto(`/main-editor?projectId=${project.id}&tab=settings&setting=profile`);
  await expect(page.getByRole("heading", { name: "User Profile", exact: true })).toBeVisible();
  await expect(fullName(page)).toHaveValue(name);
  return user;
}

async function makeAvatar(page, large = false) {
  const url = await page.evaluate((useNoise) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = useNoise ? 1024 : 64;
    const ctx = canvas.getContext("2d");
    if (useNoise) {
      const pixels = ctx.createImageData(canvas.width, canvas.height);
      let seed = 12345;
      for (let offset = 0; offset < pixels.data.length; offset += 4) {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        pixels.data[offset] = seed & 255;
        pixels.data[offset + 1] = (seed >>> 8) & 255;
        pixels.data[offset + 2] = (seed >>> 16) & 255;
        pixels.data[offset + 3] = 255;
      }
      ctx.putImageData(pixels, 0, 0);
    } else {
      ctx.fillStyle = "#247b70";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    return canvas.toDataURL("image/png");
  }, large);

  return {
    url,
    file: {
      name: large ? "avatar_large.png" : "avatar_sample.png",
      mimeType: "image/png",
      buffer: Buffer.from(url.split(",")[1], "base64"),
    },
  };
}

async function uploadAvatar(page, file) {
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "Upload New Photo", exact: true }).click(),
  ]);
  await chooser.setFiles(file);
  await expect(avatarArea(page).getByRole("img", { name: "Avatar", exact: true })).toBeVisible();
}

test("TC_PROF_01 the account email is shown read-only", async ({ page }) => {
  const { email } = await openProfile(page, "prof01");
  const field = page.getByText("Email Address", { exact: true }).locator("xpath=../..").locator("input");

  await expect(field).toHaveValue(email);
  await expect(field).toHaveJSProperty("readOnly", true);
});

test("TC_PROF_02 saving a valid edit shows the profile success toast", async ({ page }) => {
  await openProfile(page, "prof02");
  await fullName(page).fill("Alex Turner");
  await saveChanges(page);

  await expect(page.getByText("Profile Saved", { exact: true })).toBeVisible();
  await expect(page.getByText("Your profile information has been updated successfully.", { exact: true })).toBeVisible();
});

test("TC_PROF_03 a saved PNG avatar appears after reload", async ({ page }) => {
  await openProfile(page, "prof03");
  const { url, file } = await makeAvatar(page);
  await uploadAvatar(page, file);
  await saveChanges(page);
  await page.getByText("Profile Saved", { exact: true }).waitFor({ state: "visible" });
  await page.reload();

  const avatar = avatarArea(page).getByRole("img", { name: "Avatar", exact: true });
  await expect(avatar).toHaveAttribute("src", url);
});

test("TC_PROF_04 removing a saved avatar restores the initials after reload", async ({ page }) => {
  const { url } = await makeAvatar(page);
  await openProfile(page, "prof04", { name: "Dinh Nguyen", avatarUrl: url });
  await avatarArea(page).getByRole("button", { name: "Remove", exact: true }).click();
  await saveChanges(page);
  await page.getByText("Profile Saved", { exact: true }).waitFor({ state: "visible" });
  await page.reload();

  await expect(avatarArea(page).getByText("DN", { exact: true })).toBeVisible();
});

test("TC_PROF_05 clicking outside the expanded avatar closes it", async ({ page }) => {
  const { url } = await makeAvatar(page);
  await openProfile(page, "prof05", { avatarUrl: url });
  await avatarArea(page).getByRole("img", { name: "Avatar", exact: true }).click();
  const expanded = avatarArea(page).getByRole("img", { name: "Expanded Avatar", exact: true });
  await expanded.waitFor({ state: "visible" });
  await expanded.locator("xpath=..").click({ position: { x: 4, y: 4 } });

  await expect(expanded).toBeHidden();
});

test("TC_PROF_06 Cancel restores the last loaded name", async ({ page }) => {
  await openProfile(page, "prof06");
  await fullName(page).fill("Modified Name");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();

  await expect(fullName(page)).toHaveValue("Alex Doe");
});

test("TC_PROF_08 an empty name shows the field validation error", async ({ page }) => {
  await openProfile(page, "prof08");
  await fullName(page).fill("");
  await saveChanges(page);

  const field = fullName(page).locator("xpath=..");
  await expect(field.getByText("Name is required!", { exact: true })).toBeVisible();
});

test("TC_PROF_09 an oversized PNG shows the avatar size toast", async ({ page }) => {
  await openProfile(page, "prof09");
  const { file } = await makeAvatar(page, true);
  expect(file.buffer.length).toBeGreaterThan(2 * 1024 * 1024);
  await uploadAvatar(page, file);
  await saveChanges(page);

  await expect(page.getByText("Avatar Too Large", { exact: true })).toBeVisible();
  await expect(page.getByText(
    "Avatar image size must not exceed 2MB. Please select a smaller photo.",
    { exact: true },
  )).toBeVisible();
});

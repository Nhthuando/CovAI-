import { expect } from "@playwright/test";
import { test } from "../../helpers/ui.mjs";
import { chatMessage, chatWorkspace, click, openHistory, reply, savedChat, sendMessage, timeout } from "./ai-analysis-fixtures.mjs";

test.describe.configure({ timeout: 240_000 });
const login = savedChat("Login coverage", "Check the sign-in coverage.");
const cart = savedChat("Cart coverage", "Check cart totals.");

test("TC_AW_01 shows the Unit Test greeting in a fresh chat", async ({ page }) => {
  await chatWorkspace(page, "aw01", {}, ({ panel }) =>
    expect(panel.getByRole("heading", { name: "How can I help with Unit Test?", exact: true })).toBeVisible(timeout));
});

test("TC_AW_02 adds the sent message to the conversation", async ({ page }) => {
  await chatWorkspace(page, "aw02", {}, async ({ panel, composer }) => {
    await sendMessage(composer);
    await expect(panel.getByText(chatMessage, { exact: true })).toBeVisible(timeout);
  });
});

test("TC_AW_03 disables Send message for empty and whitespace-only input", async ({ page }) => {
  await chatWorkspace(page, "aw03", {}, async ({ panel, composer }) => {
    for (const value of ["", "   "]) {
      await composer.fill(value);
      await expect(panel.getByRole("button", { name: "Send message", exact: true })).toBeDisabled();
    }
  });
});

test("TC_AW_04 attaches the project file selected by mention", async ({ page }) => {
  await chatWorkspace(page, "aw04", {}, async ({ panel, composer }) => {
    await composer.fill("@src/utils.js");
    await expect(panel.getByText("utils.js", { exact: true })).toBeVisible(timeout);
    await composer.press("Enter");
    const attachment = panel.getByTitle("Remove", { exact: true }).locator("..");
    await expect(attachment.getByText("utils.js", { exact: true })).toBeVisible(timeout);
  });
});

test("TC_AW_05 removes the uploaded attachment chip", async ({ page }) => {
  await chatWorkspace(page, "aw05", {}, async ({ panel }) => {
    const attach = panel.getByTitle("Attach file or image", { exact: true });
    const chooser = page.waitForEvent("filechooser", timeout);
    await click(attach);
    await (await chooser).setFiles({
      name: "sample.js", mimeType: "text/javascript", buffer: Buffer.from("export const sample = 1;"),
    });
    const attachment = panel.getByText("sample.js", { exact: true });
    await expect(attachment).toBeVisible(timeout);
    await click(panel.getByTitle("Remove", { exact: true }));
    await expect(attachment).toHaveCount(0, timeout);
  });
});

test("TC_AW_06 filters conversation history by title", async ({ page }) => {
  await chatWorkspace(page, "aw06", { sessions: [login, cart] }, async ({ panel }) => {
    const search = await openHistory(panel);
    await expect(panel.getByText(cart.title, { exact: true })).toBeVisible(timeout);
    await search.fill(login.title);
    await expect(panel.getByText(login.title, { exact: true })).toBeVisible(timeout);
    await expect(panel.getByText(cart.title, { exact: true })).toHaveCount(0, timeout);
  });
});

test("TC_AW_07 displays the confirmation toast after renaming a conversation", async ({ page }) => {
  await chatWorkspace(page, "aw07", { sessions: [login] }, async ({ panel }) => {
    await openHistory(panel);
    await click(panel.getByTitle("Rename conversation", { exact: true }));
    const save = panel.getByTitle("Save", { exact: true });
    await save.locator("..").getByRole("textbox").fill("Login edge cases");
    await click(save);
    await expect(page.getByText("Conversation title updated.", { exact: true })).toBeVisible(timeout);
  });
});

test("TC_AW_08 opens the What AI knows dialog", async ({ page }) => {
  await chatWorkspace(page, "aw08", {}, async ({ panel }) => {
    await click(panel.getByRole("button", { name: "What AI knows", exact: true }));
    const dialog = page.getByRole("dialog", { name: "What AI knows", exact: true });
    await expect(dialog.getByRole("heading", { name: "What AI knows", exact: true })).toBeVisible(timeout);
  });
});

test("TC_AW_09 copies the assistant reply to the clipboard", async ({ page }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await chatWorkspace(page, "aw09", {}, async ({ panel, composer }) => {
    await sendMessage(composer);
    const message = panel.getByText(reply, { exact: true });
    await expect(message).toBeVisible(timeout);
    const text = await message.innerText();
    await message.hover();
    await click(panel.getByTitle("Copy message", { exact: true }));
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(text);
  });
});

test("TC_AW_10 removes the deleted conversation from History", async ({ page }) => {
  const disposable = savedChat("Disposable chat", "Confirm this can be deleted.");
  await chatWorkspace(page, "aw10", { sessions: [disposable] }, async ({ panel }) => {
    await openHistory(panel);
    const title = panel.getByText(disposable.title, { exact: true });
    await expect(title).toBeVisible(timeout);
    await click(panel.getByTitle("Delete conversation", { exact: true }));
    await expect(title).toHaveCount(0, timeout);
  });
});

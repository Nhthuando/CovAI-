import test from "node:test";
import assert from "node:assert/strict";
import {
  getProjectFileDisplayName,
  createProjectFileAttachment,
  formatComposerAttachmentLabel,
} from "./aiPanelAttachments.js";

test("TC_AW_04: @src/utils.js selection creates a project_file attachment labeled utils.js (not @src/utils.js)", () => {
  const attachment = createProjectFileAttachment({ path: "src/utils.js" });

  assert.deepEqual(attachment, {
    id: "proj-src/utils.js",
    type: "project_file",
    name: "utils.js",
    path: "src/utils.js",
  });
  assert.equal(formatComposerAttachmentLabel(attachment), "utils.js");
});

test("formatComposerAttachmentLabel falls back cleanly to path basename and handles other attachment types", () => {
  assert.equal(getProjectFileDisplayName("server\\src\\utils.js"), "utils.js");
  assert.equal(
    formatComposerAttachmentLabel({ type: "project_file", path: "src/utils.js" }),
    "utils.js",
  );
  assert.equal(
    formatComposerAttachmentLabel({ type: "file", name: "report.json" }),
    "report.json",
  );
  assert.equal(
    formatComposerAttachmentLabel({ type: "image", name: "screenshot.png" }),
    "screenshot.png",
  );
});

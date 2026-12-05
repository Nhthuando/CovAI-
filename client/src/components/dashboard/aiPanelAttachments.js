/**
 * Pure attachment formatting helpers for the COV AI assistant composer.
 */

/**
 * Extracts a clean display basename from a repository file path.
 * @param {string} [filePath]
 * @returns {string}
 */
export function getProjectFileDisplayName(filePath = "") {
  const clean = String(filePath || "")
    .replace(/\\/g, "/")
    .replace(/^.*\/repo\//, "")
    .replace(/^\/+/, "");
  return clean.split("/").pop() || clean;
}

/**
 * Builds the composer attachment payload when a project file is selected via `@`.
 * @param {{ path?: string, name?: string }} file
 * @returns {{ id: string, type: "project_file", name: string, path: string } | null}
 */
export function createProjectFileAttachment(file) {
  if (!file?.path) return null;
  const path = String(file.path);
  return {
    id: `proj-${path}`,
    type: "project_file",
    name: file.name || getProjectFileDisplayName(path),
    path,
  };
}

/**
 * Formats the label rendered inside an above-composer attachment chip.
 * @param {{ type?: string, name?: string, path?: string } | null | undefined} attachment
 * @returns {string}
 */
export function formatComposerAttachmentLabel(attachment) {
  if (!attachment || typeof attachment !== "object") return "";
  if (attachment.type === "project_file") {
    return attachment.name || getProjectFileDisplayName(attachment.path);
  }
  return attachment.name || "";
}

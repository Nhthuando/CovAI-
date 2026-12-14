/**
 * Paths such as tests/unit/integrations/mail.test.js or tests/unit/api/users.test.js mirror a source folder.
 * They are unit tests, even though a folder in them is named like another test layer.
 */
export const isUnitLayerPath = (filePath) => {
  const normalized = String(filePath || "").replace(/\\/g, "/");
  return /(?:^|\/)unit(?:[-_]?tests?)?\//i.test(normalized) || /\.unit\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(normalized);
};

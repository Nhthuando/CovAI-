/* Pure helpers for ProjectArchitecturePanel (role labels, AI summary keys, file lookup). */

const UNKNOWN_ROLE = "unknown";

/**
 * Capitalize a raw role id so unknown future roles keep their own name,
 * e.g. "middleware" -> "Middleware", "api-gateway" -> "Api gateway".
 */
export const formatRoleLabel = (role) => {
  const text = String(role || "")
    .trim()
    .replace(/[_-]+/g, " ");
  if (!text) return "";
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/**
 * Resolve the visual theme of a role. Roles missing from the palette fall back
 * to the neutral "unknown" theme but keep their own capitalized label; only the
 * role "unknown" (or an empty role) is labelled "Other".
 */
export const resolveRoleTheme = (role, themes) => {
  const roleKey = role || UNKNOWN_ROLE;
  if (themes[roleKey]) return themes[roleKey];
  const fallback = themes[UNKNOWN_ROLE];
  return { ...fallback, label: formatRoleLabel(roleKey) || fallback.label };
};

/** Cache / request key of an AI summary: scoped by snapshot AND file. */
export const aiSummaryKey = (snapshotId, filePath) =>
  snapshotId && filePath ? `${snapshotId}:${filePath}` : "";

const normalizePath = (value) =>
  String(value || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .toLowerCase();

/**
 * Find the graph node of a project-relative path (exact id/relativePath first,
 * then a path-suffix match for absolute paths). Returns null when not found.
 */
export const findArchitectureNode = (nodes, filePath) => {
  const target = normalizePath(filePath);
  if (!target || !Array.isArray(nodes)) return null;
  const exact = nodes.find(
    (n) =>
      normalizePath(n.relativePath) === target || normalizePath(n.id) === target,
  );
  if (exact) return exact;
  return (
    nodes.find((n) => {
      const rel = normalizePath(n.relativePath);
      return rel && (target.endsWith(`/${rel}`) || rel.endsWith(`/${target}`));
    }) || null
  );
};

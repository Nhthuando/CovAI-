const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Regex source matching the concrete URLs of an Express route path. Supports ":id", ":id?",
 * ":id(\\d+)" and the wildcards "*", "/*" and "/*splat"; everything else is matched literally, so a
 * route such as app.get("*") can no longer produce an invalid expression.
 *
 * @param {string} routePath
 * @returns {string}
 */
export const routePathPattern = (routePath) => {
  const clean = String(routePath || "/").replace(/\/+$/, "") || "/";
  let pattern = "";
  let last = 0;
  const token = /\/:[A-Za-z0-9_]+(?:\([^)]*\))?\?|:[A-Za-z0-9_]+(?:\([^)]*\))?|\*[A-Za-z0-9_]*/g;
  for (const match of clean.matchAll(token)) {
    pattern += escapeRegex(clean.slice(last, match.index));
    if (match[0].startsWith("/")) pattern += "(?:/[^/]+)?";
    else pattern += match[0].startsWith("*") ? ".*" : "[^/]+";
    last = match.index + match[0].length;
  }
  return pattern + escapeRegex(clean.slice(last));
};

/** Anchored matcher for a full request path. */
export const routePathRegex = (routePath, flags = "") =>
  new RegExp(`^${routePathPattern(routePath)}$`, flags);

/** True for catch-all routes, which must only match when no specific route does. */
export const isWildcardRoute = (routePath) => String(routePath || "").includes("*");

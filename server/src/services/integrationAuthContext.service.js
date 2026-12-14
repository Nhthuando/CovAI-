const MAX_CONTEXT = 16000;
const TOKEN_SOURCE = /\breq(?:uest)?\.(?:cookies|signedCookies|headers|session|get\s*\(|header\s*\()/;
const REJECTS = /\b401\b|unauthori[sz]ed|unauthenticated/i;
const CREDENTIAL = /cookie|authorization|token|session|api[-_]?key/i;
const ISSUES_TOKEN = /^(?:sign|generate|issue|create|encode|make)\w*(?:token|jwt|session|cookie)\w*$/i;
const NOT_A_LOGIN = /checkout|payment|mail|reset|registration|verification|invite/i;
const COMMON_CALLS = new Set([
  "if", "for", "while", "switch", "catch", "return", "function", "require", "next", "status", "json", "send", "Error",
  "Date", "Boolean", "String", "Number", "includes", "startsWith", "split", "trim", "replace", "test", "toString", "get",
  "Array", "isArray", "Object", "keys", "now", "AppError", "push", "map", "filter", "find", "parse", "stringify", "set",
]);

const pathOf = (file) => String(file?.path || file?.filePath || "").replace(/\\/g, "/");
const isTest = (filePath) => /(?:^|\/)(?:tests?|__tests__|spec|e2e|cypress)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(filePath);
const isServerCode = (filePath) =>
  /\.[cm]?[jt]s$/i.test(filePath) && !/(?:^|\/)(?:node_modules|dist|build|coverage|client|frontend|public|scripts?|prisma)\//i.test(filePath);

/** Text of the function, method or constant called `name`, cut at the closing brace. */
const definitionOf = (code, name) => {
  const match = new RegExp(
    `^[ \\t]*(?:export\\s+)?(?:(?:async\\s+)?function\\s+${name}\\s*\\(|(?:const|let|var)\\s+${name}\\s*=|(?:static\\s+)?(?:async\\s+)?${name}\\s*\\([^;]*\\)\\s*\\{|${name}\\s*:\\s*(?:async\\b|function\\b|\\())`,
    "m",
  ).exec(code);
  if (!match) return null;
  // Skip the parameter list first: a destructured parameter has braces of its own.
  let start = code.indexOf("(", match.index);
  if (start >= 0 && !code.slice(match.index, start).includes("{")) {
    for (let parens = 0; start < code.length; start++) {
      if (code[start] === "(") parens++;
      else if (code[start] === ")" && --parens === 0) break;
    }
  } else start = match.index;
  let depth = 0;
  for (let i = code.indexOf("{", start); i >= 0 && i < code.length; i++) {
    if (code[i] === "{") depth++;
    else if (code[i] === "}" && --depth === 0) return code.slice(match.index, Math.min(i + 1, match.index + 1800));
  }
  return code.slice(match.index, match.index + 600);
};

/**
 * Shows the model how the project really authenticates a request: the middleware, the functions it calls,
 * the functions that issue a valid token and how existing tests sign in. Without it, protected endpoints
 * are called with an invented token and every case stops at 401 before reaching the handler.
 */
export const buildAuthContext = (sourceCode = [], testFiles = []) => {
  const files = [...(sourceCode || []), ...(testFiles || [])].filter((file) => file?.content && !/(?:^|\/)node_modules\//.test(pathOf(file)));
  const server = files.filter((file) => isServerCode(pathOf(file)) && !isTest(pathOf(file)));
  const guards = server
    .filter((file) => /auth|guard|protect|session|permission|middleware|jwt|token/i.test(pathOf(file)))
    .filter((file) => TOKEN_SOURCE.test(file.content) && REJECTS.test(file.content) && CREDENTIAL.test(file.content) && /\bnext\s*\(/.test(file.content))
    .filter((file) => !/\.(?:get|post|put|patch|delete)\s*\(\s*['"`]\//.test(file.content))
    .sort((a, b) => Number(/auth/i.test(pathOf(b))) - Number(/auth/i.test(pathOf(a))))
    .slice(0, 2);
  if (!guards.length) return "";

  const parts = guards.map((file) => `// Guard: ${pathOf(file)}\n${file.content.slice(0, 6500)}`);
  const called = new Set(
    guards.flatMap((file) => [...file.content.matchAll(/(?:\.|\b)([A-Za-z_$][\w$]*)\s*\(/g)].map((match) => match[1])),
  );
  const guardCode = guards.map((file) => file.content).join("\n");
  const wanted = [...called].filter((name) => !COMMON_CALLS.has(name) && !definitionOf(guardCode, name));
  for (const file of server) {
    if (guards.includes(file)) continue;
    const issuers = [...file.content.matchAll(/\b(?:function\s+|const\s+|async\s+)([A-Za-z_$][\w$]*)/g)]
      .map((match) => match[1])
      .filter((name) => ISSUES_TOKEN.test(name) && !NOT_A_LOGIN.test(name));
    for (const name of new Set([...wanted, ...issuers])) {
      const code = definitionOf(file.content, name);
      if (code) parts.push(`// ${pathOf(file)}\n${code}`);
    }
    if (/(?:^|\/)(?:config|env)(?:\/|\.|$)/i.test(pathOf(file)) && !/\.example/.test(pathOf(file))) {
      const lines = file.content.split("\n").filter((line) => /cookie|origin|session|csrf|issuer|audience|jwt/i.test(line));
      if (lines.length) parts.push(`// ${pathOf(file)} (related settings)\n${lines.slice(0, 30).join("\n")}`);
    }
  }
  for (const file of files.filter((item) => isTest(pathOf(item)))) {
    const lines = file.content.split("\n");
    const at = lines.findIndex((line) => /\b(?:sign|generate|create|issue)\w*(?:Jwt|JWT|Token|Session)\w*\s*\(|\.set\(\s*['"](?:Cookie|Authorization)['"]/.test(line));
    if (at < 0) continue;
    parts.push(`// How an existing test signs in: ${pathOf(file)}\n${lines.slice(Math.max(0, at - 30), at + 30).join("\n")}`);
    break;
  }

  return `### 1.4 AUTHENTICATION (REAL CODE, MANDATORY FOR PROTECTED ENDPOINTS)
Every case except the Auth / Permission one must get PAST this guard. Build exactly what it verifies: a token from the project's own signing function with the right argument names, the session or user record it looks up (id, owner, expiry, revocation and every other checked field) in the mocked database, and each header or cookie it reads (Origin and CSRF included). A 401 or 403 in any other case means the test setup is wrong.
\`\`\`javascript
${parts.join("\n\n").slice(0, MAX_CONTEXT)}
\`\`\`

`;
};

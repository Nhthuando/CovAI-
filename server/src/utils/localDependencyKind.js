import fs from "fs";
import path from "path";

const EXTENSIONS = ["", ".js", ".cjs", ".mjs", ".jsx", ".ts", ".tsx", ".cts", ".mts", "/index.js", "/index.ts", "/index.mjs", "/index.cjs"];
const SAFE_PACKAGES = new Set([
  "assert", "buffer", "crypto", "events", "path", "querystring", "string_decoder", "url", "util",
  "zod", "joi", "yup", "validator", "lodash", "lodash-es", "uuid", "nanoid", "ms", "bytes",
  "dayjs", "date-fns", "moment", "bignumber.js", "decimal.js", "clsx", "classnames",
]);
const IO_USAGE =
  /\b(?:fetch|XMLHttpRequest|WebSocket|localStorage|sessionStorage)\b|\bprocess\.(?:env|exit|on|cwd|stdin|stdout)\b|\bset(?:Interval|Timeout)\s*\(|\bnew\s+\w*(?:Client|Pool|Redis|Queue|Worker|Connection|Transport)\b|\bimport\s*\(/;
const MAX_DEPTH = 4;

const resolveLocalFile = (fromFile, specifier) => {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [...EXTENSIONS.map((ext) => base + ext), base.replace(/\.js$/, ".ts")];
  return candidates.find((file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile()) || null;
};

const specifiersOf = (code) =>
  [...code.matchAll(/(?:\bfrom\s*|\bimport\s*|\brequire\s*\(\s*)(["'`])([^"'`\n]+)\1/g)].map((match) => match[2]);

const isPureFile = (file, depth, seen) => {
  if (seen.has(file)) return true;
  if (depth > MAX_DEPTH || !/\.[cm]?[jt]sx?$/.test(file)) return file.endsWith(".json");
  seen.add(file);
  let code;
  try {
    code = fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
  } catch (error) {
    console.warn(`[localDependencyKind] Cannot read ${file}: ${error.message}`);
    return false;
  }
  if (IO_USAGE.test(code)) return false;
  return specifiersOf(code).every((specifier) => {
    if (specifier.startsWith(".")) {
      const next = resolveLocalFile(file, specifier);
      return Boolean(next) && isPureFile(next, depth + 1, seen);
    }
    return SAFE_PACKAGES.has(specifier.replace(/^node:/, ""));
  });
};

/**
 * A pure local module (helpers, constants, error classes, validators) has no I/O, so a unit test runs
 * against the real code. Replacing it with invented return values makes correct expectations fail.
 * @param {string} sourceFile absolute path of the file under test
 * @param {string} specifier relative import specifier used in it
 */
export const isPureLocalDependency = (sourceFile, specifier) => {
  if (!sourceFile || !specifier?.startsWith(".")) return false;
  const file = resolveLocalFile(sourceFile, specifier);
  return Boolean(file) && isPureFile(file, 0, new Set());
};

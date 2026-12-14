import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  explainIstanbulCoverageGaps,
  explainSystemCoverageGaps,
} from "../services/coverageGapExplainer.service.js";

describe("coverageGapExplainer.service", () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "covai-gap-test-"));
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("explains Istanbul uncovered branches, security/validation guards, catch blocks, and uninvoked functions generically", () => {
    const backendSrc = [
      "import path from 'node:path';",
      "const root = '/srv/public';",
      "export function resolveMime(ext) {",
      "  const map = { '.js': 'text/javascript' };",
      "  return map[ext] || 'application/octet-stream';",
      "}",
      "export async function handleAsset(req, res, loader) {",
      "  const target = req.url === '/' ? 'index.html' : req.url.slice(1);",
      "  const resolved = path.resolve(root, target);",
      "  if (!resolved.startsWith(path.resolve(root))) {",
      "    res.status(403).json({ message: 'Access denied' });",
      "    return;",
      "  }",
      "  try {",
      "    const data = await loader(resolved);",
      "    res.status(200).send(data);",
      "  } catch (err) {",
      "    res.status(404).json({ message: 'Not found' });",
      "  }",
      "}",
      "export function unusedExportedHelper(x) {",
      "  return x * 2;",
      "}",
      "export function errorMiddleware(err, req, res, next) {",
      "  res.status(500).json({ error: err.message });",
      "}",
    ].join("\n");

    const filePath = path.join(tmpRoot, "src", "assetHandler.js");
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, backendSrc, "utf8");

    const fullCoveredFile = path.join(tmpRoot, "src", "math.js");
    fs.writeFileSync(fullCoveredFile, "export const add = (a, b) => a + b;\n", "utf8");

    const coverageFinal = {
      [filePath]: {
        path: filePath,
        statementMap: {
          "0": { start: { line: 5, column: 2 }, end: { line: 5, column: 49 } },
          "1": { start: { line: 11, column: 4 }, end: { line: 11, column: 55 } },
          "2": { start: { line: 12, column: 4 }, end: { line: 12, column: 11 } },
          "3": { start: { line: 18, column: 4 }, end: { line: 18, column: 51 } },
          "4": { start: { line: 22, column: 2 }, end: { line: 22, column: 15 } },
          "5": { start: { line: 25, column: 2 }, end: { line: 25, column: 47 } },
        },
        s: { "0": 3, "1": 0, "2": 0, "3": 0, "4": 0, "5": 0 },
        branchMap: {
          "0": {
            type: "binary-expr",
            line: 5,
            locations: [
              { start: { line: 5, column: 9 }, end: { line: 5, column: 17 } },
              { start: { line: 5, column: 21 }, end: { line: 5, column: 47 } },
            ],
          },
          "1": {
            type: "cond-expr",
            line: 8,
            locations: [
              { start: { line: 8, column: 35 }, end: { line: 8, column: 47 } },
              { start: { line: 8, column: 50 }, end: { line: 8, column: 66 } },
            ],
          },
          "2": {
            type: "if",
            line: 10,
            locations: [
              { start: { line: 10, column: 2 }, end: { line: 13, column: 3 } },
              { start: { line: 10, column: 2 }, end: { line: 13, column: 3 } },
            ],
          },
        },
        b: {
          "0": [3, 0],
          "1": [0, 3],
          "2": [0, 3],
        },
        fnMap: {
          "0": {
            name: "unusedExportedHelper",
            decl: { start: { line: 21, column: 16 }, end: { line: 21, column: 36 } },
            loc: { start: { line: 21, column: 40 }, end: { line: 23, column: 1 } },
          },
          "1": {
            name: "errorMiddleware",
            decl: { start: { line: 24, column: 16 }, end: { line: 24, column: 31 } },
            loc: { start: { line: 24, column: 53 }, end: { line: 26, column: 1 } },
          },
        },
        f: { "0": 0, "1": 0 },
      },
      [fullCoveredFile]: {
        path: fullCoveredFile,
        statementMap: {
          "0": { start: { line: 1, column: 0 }, end: { line: 1, column: 35 } },
        },
        s: { "0": 4 },
        branchMap: {},
        b: {},
        fnMap: {
          "0": {
            name: "add",
            decl: { start: { line: 1, column: 13 }, end: { line: 1, column: 16 } },
            loc: { start: { line: 1, column: 19 }, end: { line: 1, column: 35 } },
          },
        },
        f: { "0": 4 },
      },
    };

    const result = explainIstanbulCoverageGaps({
      coverageFinal,
      rootDir: tmpRoot,
      pillar: "integration",
      allowedFiles: ["src/assetHandler.js", "src/math.js"],
    });

    expect(result).toBeTruthy();
    expect(result.filesWithGapsCount).toBe(1);
    expect(result.files[0].filePath).toBe("src/assetHandler.js");

    const reasonsText = result.files[0].items.map((i) => i.reason).join("\n");
    expect(reasonsText).toMatch(/Fallback default branch/i);
    expect(reasonsText).toMatch(/True branch of ternary/i);
    expect(reasonsText).toMatch(/Security \/ directory-boundary guard/i);
    expect(reasonsText).toMatch(/Error catch block returning HTTP 404/i);
    expect(reasonsText).toMatch(/unusedExportedHelper/);
    expect(reasonsText).toMatch(/Express error middleware `errorMiddleware`/);
  });

  test("explains System E2E frontend and backend tier coverage gaps in plain English", () => {
    const frontendSrc = [
      "async function fetchItems() {",
      "  try {",
      "    const response = await fetch('/api/items');",
      "    if (!response.ok) throw new Error('Failed');",
      "    return await response.json();",
      "  } catch (error) {",
      "    console.error(error);",
      "    document.querySelector('#err').hidden = false;",
      "  }",
      "}",
    ].join("\n");

    const backendSrc = [
      "export function route(req, res) {",
      "  if (req.method === 'GET') {",
      "    res.end('ok');",
      "    return;",
      "  }",
      "  res.writeHead(405);",
      "  res.end('Method not allowed');",
      "}",
    ].join("\n");

    fs.mkdirSync(path.join(tmpRoot, "public"), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, "public", "app.js"), frontendSrc, "utf8");
    fs.writeFileSync(path.join(tmpRoot, "server.js"), backendSrc, "utf8");

    const measurement = {
      status: "MEASURED",
      tiers: {
        frontend: {
          status: "MEASURED",
          files: [
            {
              path: "public/app.js",
              counters: {
                lines: { covered: 6, total: 9, pct: 66.7 },
                branches: { covered: 1, total: 2, pct: 50 },
                functions: { covered: 1, total: 1, pct: 100 },
                statements: { covered: 6, total: 9, pct: 66.7 },
              },
              uncoveredLines: ["7", "8"],
              uncoveredBranches: [{ id: "0", index: 0, line: 4 }],
              uncoveredStatements: [{ id: "3", line: 4 }],
              uncoveredFunctions: [],
            },
          ],
        },
        backend: {
          status: "MEASURED",
          files: [
            {
              path: "server.js",
              counters: {
                lines: { covered: 4, total: 6, pct: 66.7 },
                branches: { covered: 1, total: 2, pct: 50 },
                functions: { covered: 1, total: 1, pct: 100 },
                statements: { covered: 4, total: 6, pct: 66.7 },
              },
              uncoveredLines: ["6", "7"],
              uncoveredBranches: [{ id: "0", index: 1, line: 2 }],
              uncoveredStatements: [],
              uncoveredFunctions: [],
            },
          ],
        },
      },
    };

    const sysResult = explainSystemCoverageGaps({
      measurement,
      rootDir: tmpRoot,
    });

    expect(sysResult).toBeTruthy();
    expect(sysResult.filesWithGapsCount).toBe(2);
    expect(sysResult.summaryText).toMatch(/System E2E exercises real browser user flows/i);

    const feFile = sysResult.files.find((f) => f.filePath === "public/app.js");
    const beFile = sysResult.files.find((f) => f.filePath === "server.js");
    expect(feFile.tier).toBe("frontend");
    expect(feFile.items.map((i) => i.reason).join("\n")).toMatch(/Upstream HTTP failure guard/i);
    expect(feFile.items.map((i) => i.reason).join("\n")).toMatch(/UI error-state catch block/i);

    expect(beFile.tier).toBe("backend");
    expect(beFile.items).toHaveLength(1);
    expect(beFile.items[0].reason).toMatch(/Unsupported HTTP method handler \(HTTP 405\)/i);
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "@jest/globals";
import { buildZeroCoverage } from "../utils/zeroCoverage.js";
import { isWildcardRoute, routePathRegex } from "../utils/routePathMatcher.js";
import { safeSingletonSpies } from "../utils/singletonSpies.js";
import { stripNullBytes } from "../utils/stripNullBytes.js";
import {
  createUnitFileFilter,
  extractProjectCoverageExclusions,
  isBusinessLogicSourceFile,
  projectSourceRules,
} from "../utils/businessLogicFileDetector.js";
import {
  findLogicSourceFiles,
  resolveRootJestConfigPath,
} from "../services/runTestsJob.service.js";
import {
  createNodeModulesStagingPath,
  publishInstalledNodeModulesAtomically,
} from "../services/dependencyResolution.service.js";
import { unitTestInventory } from "../services/unitTestFilePolicy.service.js";
import { buildSelfListeningEntryGuide } from "../services/integrationAiTestGenerator.service.js";

const roots = [];
const project = (files) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "covai-any-project-"));
  roots.push(root);
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("zero coverage of files no test loaded", () => {
  it("counts executable statements instead of text lines", () => {
    const entry = buildZeroCoverage("// note\n\n/* a\n b */\nexport const f = (x) => {\n  if (x) return 1;\n  return 2;\n};\n", "f.js");
    expect(Object.keys(entry.s)).toHaveLength(4);
    expect(Object.keys(entry.f)).toHaveLength(1);
    expect(Object.values(entry.s).every((hits) => hits === 0)).toBe(true);
  });
  it("accepts TypeScript and sloppy CommonJS", () => {
    expect(buildZeroCoverage("export const n = (x: number): number => x;", "n.ts")).not.toBeNull();
    expect(buildZeroCoverage("var delete_ = 010; module.exports = delete_;", "old.js")).not.toBeNull();
  });
});

describe("route matching", () => {
  it.each([
    ["*", "/anything/here", true],
    ["/api/*", "/api/a/b", true],
    ["/users/:id", "/users/7", true],
    ["/users/:id", "/users/7/posts", false],
    ["/users/:id?", "/users", true],
    ["/v1.0/ping", "/v1x0/ping", false],
    ["/f/:id(\\d+)", "/f/12", true],
    ["/", "/", true],
  ])("%s against %s is %s", (route, url, expected) => {
    expect(routePathRegex(route).test(url)).toBe(expected);
  });
  it("recognises catch-all routes", () => {
    expect(isWildcardRoute("*")).toBe(true);
    expect(isWildcardRoute("/users/:id")).toBe(false);
  });
});

it("spies on an exported instance as well as on an exported class", () => {
  const code = safeSingletonSpies('jest.spyOn(service.default.prototype, "run"); jest.spyOn(Foo.prototype, "run");');
  expect(code).toBe('jest.spyOn((service.default.prototype ?? service.default), "run"); jest.spyOn(Foo.prototype, "run");');
});

it("removes U+0000 without touching other values", () => {
  const date = new Date();
  const clean = { a: ["x"], date };
  expect(stripNullBytes(clean)).toBe(clean);
  expect(stripNullBytes({ a: ["x\u0000y"], date, n: 1 })).toEqual({ a: ["xy"], date, n: 1 });
});

describe("projects made only of entry files", () => {
  it("measures server.js and public/app.js when nothing else exists", () => {
    const root = project({ "server.js": "export const a = 1;", "public/app.js": "const b = 2;", "tests/app.test.js": "" });
    expect(findLogicSourceFiles(root).map((file) => file.relativePath)).toEqual(["public/app.js", "server.js"]);
    expect(isBusinessLogicSourceFile("public/app.js", extractProjectCoverageExclusions(root))).toBe(true);
  });
  it("keeps the strict rules when the project has business files", () => {
    const root = project({ "server.js": "", "src/services/a.service.js": "export const a = 1;" });
    expect(findLogicSourceFiles(root).map((file) => file.relativePath)).toEqual(["src/services/a.service.js"]);
    expect(isBusinessLogicSourceFile("server.js", projectSourceRules(root))).toBe(false);
  });
});

describe("files CovAI counts", () => {
  it("are listed relative to the package so Jest measures them although the project leaves them out", async () => {
    const { countedCoverageFiles } = await import("../services/runTestsJob.service.js");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "covai-counted-"));
    try {
      fs.mkdirSync(path.join(root, "backend/src/services"), { recursive: true });
      for (const name of ["worker.js", "services/cart.js", "services/[id].js"]) {
        fs.writeFileSync(path.join(root, "backend/src", name), "export const run = (a) => (a ? 1 : 2);\n");
      }
      const files = countedCoverageFiles(root, path.join(root, "backend"));
      expect(files).toEqual(expect.arrayContaining(["src/worker.js", "src/services/cart.js", "src/services/?id?.js"]));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Jest config of a nested package", () => {
  it("is not applied to the root run", () => {
    const root = project({ "package.json": "{}", "server/package.json": "{}", "server/jest.config.js": "", "config/jest.config.js": "", "jest.config.js": "" });
    expect(resolveRootJestConfigPath(root, path.join(root, "server/jest.config.js"))).toBeNull();
    expect(resolveRootJestConfigPath(root, path.join(root, "config/jest.config.js"))).toContain("jest.config.js");
    expect(resolveRootJestConfigPath(root, path.join(root, "jest.config.js"))).toContain("jest.config.js");
    expect(resolveRootJestConfigPath(root, null)).toBeNull();
  });
});

describe("dependency publishing", () => {
  it("never exposes a half-copied node_modules to source scanners", () => {
    const root = project({ "src/a.service.js": "", "node_modules.covai-staging-1/pkg/index.js": "" });
    const staging = createNodeModulesStagingPath(path.join(root, "node_modules"));
    fs.mkdirSync(path.join(staging, "pkg"), { recursive: true });
    fs.writeFileSync(path.join(staging, "pkg/utils.js"), "");
    expect(unitTestInventory(root).sourcePaths).toEqual(["src/a.service.js"]);
    expect(findLogicSourceFiles(root, { bypassCache: true }).map((file) => file.relativePath)).toEqual(["src/a.service.js"]);
  });
  it("publishes the copy and leaves no staging folder behind", () => {
    const root = project({ "work/node_modules/pkg/index.js": "1", "app/package.json": "{}" });
    expect(publishInstalledNodeModulesAtomically(path.join(root, "work/node_modules"), path.join(root, "app/node_modules"))).toBe(true);
    expect(fs.existsSync(path.join(root, "app/node_modules/pkg/index.js"))).toBe(true);
    expect(fs.readdirSync(path.join(root, "app/.covai-temp"))).toEqual([]);
  });
});

describe("server bootstrap guidance", () => {
  const source = "import http from 'node:http';\nconst s = http.createServer(() => {});\ns.listen(3000);\n";
  it("is given for an entry that only listens", () => {
    expect(buildSelfListeningEntryGuide([{ path: "server.js", content: source }], "tests/integration/api.test.js")).toContain("await import('../../server.js');");
  });
  it("is omitted when the entry exports its server or uses Express", () => {
    expect(buildSelfListeningEntryGuide([{ path: "server.js", content: `${source}export default s;` }])).toBe("");
    expect(buildSelfListeningEntryGuide([{ path: "server.js", content: `const app = express();\n${source}` }])).toBe("");
  });
});

describe("unit test file eligibility filter", () => {
  it("excludes app.js and routes/*.js when business-logic files exist", () => {
    const root = project({
      "backend/app.js": "export const app = () => {};",
      "backend/db.js": "export const query = () => {};",
      "backend/validation.js": "export const validate = () => {};",
      "backend/routes/auth.js": "export const login = () => {};",
      "backend/routes/product.js": "export const list = () => {};",
      "backend/routes/users.js": "export const getUsers = () => {};",
    });
    const filter = createUnitFileFilter({ rootDir: root });
    expect(filter.useBroadFallback).toBe(false);
    expect(filter.isEligible("backend/db.js")).toBe(true);
    expect(filter.isEligible("backend/validation.js")).toBe(true);
    expect(filter.isEligible("backend/app.js")).toBe(false);
    expect(filter.isEligible("backend/routes/auth.js")).toBe(false);
    expect(filter.isEligible("backend/routes/product.js")).toBe(false);
    expect(filter.isEligible("backend/routes/users.js")).toBe(false);
  });

  it("excludes routes/*.js from stale DB candidatePaths even when rootDir is absent", () => {
    const filter = createUnitFileFilter({
      candidatePaths: ["backend/db.js", "backend/routes/auth.js", "backend/app.js"],
    });
    expect(filter.useBroadFallback).toBe(false);
    expect(filter.isEligible("backend/db.js")).toBe(true);
    expect(filter.isEligible("backend/routes/auth.js")).toBe(false);
    expect(filter.isEligible("backend/app.js")).toBe(false);
  });

  it("keeps entry files when project has only entry/route files", () => {
    const root = project({
      "server.js": "export const start = () => {};",
      "public/app.js": "export const boot = () => {};",
    });
    const filter = createUnitFileFilter({ rootDir: root });
    expect(filter.useBroadFallback).toBe(false);
    expect(filter.isEligible("server.js")).toBe(true);
    expect(filter.isEligible("public/app.js")).toBe(true);
  });

  it("falls back to broad scan only when project has no backend JS/TS sources", () => {
    const root = project({
      "client/src/App.jsx": "export const App = () => null;",
    });
    const filter = createUnitFileFilter({ rootDir: root });
    expect(filter.useBroadFallback).toBe(true);
    expect(filter.isEligible("client/src/App.jsx")).toBe(true);
  });
});

import { test, expect, jest } from "@jest/globals";
import {
  addedLineNumbers,
  buildProposal,
  buildPullRequestRemediationPreview,
  computeLineDiff,
  detectTestFramework,
  findNearestPackageJson,
  hasExistingTest,
  isRemediationCandidate,
  parseUnifiedPatch,
  resolveTestPath,
  selectRemediationTargets,
} from "./gitPullRequestRemediation.service.js";

const patch = "@@ -1,3 +1,4 @@\n keep\n-old\n+new\n+extra\n tail";

test("computeLineDiff counts added and removed lines", () => {
  const diff = computeLineDiff("a\nb\nc\n", "a\nx\nc\nd\n");
  expect(diff.additions).toBe(2);
  expect(diff.deletions).toBe(1);
  expect(diff.rows.map((r) => r.type)).toEqual(["ctx", "del", "add", "ctx", "add"]);
  expect(computeLineDiff("", "one\ntwo\n")).toMatchObject({ additions: 2, deletions: 0 });
});

test("parseUnifiedPatch numbers lines and marks hunks", () => {
  const rows = parseUnifiedPatch(patch);
  expect(rows[0].type).toBe("hunk");
  expect(rows.filter((r) => r.type === "add").map((r) => r.newLine)).toEqual([2, 3]);
  expect(rows.find((r) => r.type === "del")).toMatchObject({ oldLine: 2, text: "old" });
  expect(addedLineNumbers(patch)).toEqual([2, 3]);
});

test("isRemediationCandidate keeps JS/TS sources only", () => {
  const f = (path, extra = {}) => ({ path, status: "modified", additions: 4, ...extra });
  expect(isRemediationCandidate(f("src/a.js"))).toBe(true);
  expect(isRemediationCandidate(f("src/a.ts"))).toBe(true);
  expect(isRemediationCandidate(f("src/a.test.js"))).toBe(false);
  expect(isRemediationCandidate(f("src/a.d.ts"))).toBe(false);
  expect(isRemediationCandidate(f("README.md"))).toBe(false);
  expect(isRemediationCandidate(f("jest.config.js"))).toBe(false);
  expect(isRemediationCandidate(f("src/a.js", { status: "removed" }))).toBe(false);
  expect(isRemediationCandidate(f("src/a.js", { additions: 0 }))).toBe(false);
});

test("selectRemediationTargets skips tested files and caps at three", () => {
  const files = ["a", "b", "c", "d", "e"].map((n, i) => ({
    path: `src/${n}.js`,
    status: "added",
    additions: 10 + i,
  }));
  const tree = ["src/a.js", "tests/a.test.js"];
  const out = selectRemediationTargets(files, tree);
  expect(out.withTests.map((f) => f.path)).toEqual(["src/a.js"]);
  expect(out.targets).toHaveLength(3);
  expect(out.targets[0].path).toBe("src/e.js");
  expect(out.overflow).toHaveLength(1);
  expect(hasExistingTest("src/a.js", tree)).toBe(true);
  expect(hasExistingTest("src/b.js", tree)).toBe(false);
});

test("detectTestFramework reads package.json", () => {
  expect(detectTestFramework({ devDependencies: { jest: "^29" } })).toMatchObject({ framework: "jest", supported: true });
  expect(detectTestFramework('{"devDependencies":{"vitest":"1"}}')).toMatchObject({ framework: "vitest", generationFramework: "vitest" });
  expect(detectTestFramework({ scripts: { test: "mocha" } })).toMatchObject({ framework: "mocha", supported: false, generationFramework: "jest" });
  expect(detectTestFramework("not json")).toMatchObject({ framework: "unknown", generationFramework: "jest" });
});

test("resolveTestPath follows the repository convention", () => {
  expect(resolveTestPath("src/a.js", [])).toBe("src/a.test.js");
  expect(resolveTestPath("src/a.ts", ["src/__tests__/b.test.ts"])).toBe("src/__tests__/a.test.ts");
  expect(resolveTestPath("src/a.js", ["tests/b.test.js"])).toBe("tests/a.test.js");
});

test("buildProposal derives counts from the diff", () => {
  const proposal = buildProposal({ path: "src/a.test.js", sourcePath: "src/a.js", framework: "jest", proposed: "x\ny\nz\n" });
  expect(proposal).toMatchObject({ isNew: true, additions: 3, deletions: 0, framework: "jest" });
  expect(proposal.diff).toHaveLength(3);
});

const makeGithub = (overrides = {}) => ({
  getPullRequest: jest.fn().mockResolvedValue({ number: 7, title: "Add math", headRef: "feat", baseRef: "main", headSha: "abc", changedFiles: 2 }),
  listPullRequestFiles: jest.fn().mockResolvedValue([
    { path: "src/math.js", status: "added", additions: 5, deletions: 0, patch: "@@ -0,0 +1,2 @@\n+a\n+b" },
    { path: "README.md", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1,2 @@\n x\n+y" },
  ]),
  listTreePaths: jest.fn().mockResolvedValue({ paths: ["src/math.js", "package.json"], truncated: false }),
  getFileContent: jest.fn(async (_u, _r, p) => (p === "package.json" ? '{"devDependencies":{"vitest":"1"}}' : "export const add = (a,b)=>a+b;\n")),
  ...overrides,
});

test("buildPullRequestRemediationPreview assembles proposals without side effects", async () => {
  const github = makeGithub();
  const generate = jest.fn().mockResolvedValue({ code: "import { test } from 'vitest';\ntest('x', () => {});\n" });
  const out = await buildPullRequestRemediationPreview({ userId: "u", repoUrl: "r", number: 7 }, { github, generate });
  expect(out.pr.number).toBe(7);
  expect(out.changedFiles.map((f) => f.path)).toEqual(["src/math.js", "README.md"]);
  expect(out.changedFiles[0].diff[1]).toMatchObject({ type: "add", newLine: 1 });
  expect(out.proposals).toHaveLength(1);
  expect(out.proposals[0]).toMatchObject({ path: "src/math.test.js", framework: "vitest", isNew: true, additions: 2, deletions: 0 });
  expect(generate).toHaveBeenCalledWith(expect.objectContaining({ framework: "vitest", uncoveredLines: [1, 2] }));
  expect(out.maxFiles).toBe(3);
});

test("buildPullRequestRemediationPreview reports failures as warnings", async () => {
  const generate = jest.fn().mockRejectedValue(new Error("quota"));
  const out = await buildPullRequestRemediationPreview({ userId: "u", repoUrl: "r", number: 7 }, { github: makeGithub(), generate });
  expect(out.proposals).toHaveLength(0);
  expect(out.warnings.join(" ")).toMatch(/Could not generate tests for src\/math\.js: quota/);
});

test("buildPullRequestRemediationPreview explains when nothing needs tests", async () => {
  const github = makeGithub({ listTreePaths: jest.fn().mockResolvedValue({ paths: ["src/math.test.js"], truncated: false }) });
  const generate = jest.fn();
  const out = await buildPullRequestRemediationPreview({ userId: "u", repoUrl: "r", number: 7 }, { github, generate });
  expect(generate).not.toHaveBeenCalled();
  expect(out.warnings.join(" ")).toMatch(/already has a test/);
});

test("findNearestPackageJson walks up to the closest manifest", () => {
  const tree = ["package.json", "client/package.json", "client/src/a.js", "server/index.js"];
  expect(findNearestPackageJson("client/src/utils/a.js", tree)).toBe("client/package.json");
  expect(findNearestPackageJson("server/index.js", tree)).toBe("package.json");
  expect(findNearestPackageJson("a.js", ["x/package.json"])).toBeNull();
});

test("preview reads the package.json nearest to each source file", async () => {
  const github = makeGithub({
    listTreePaths: jest.fn().mockResolvedValue({ paths: ["client/package.json", "client/src/math.js"], truncated: false }),
    listPullRequestFiles: jest.fn().mockResolvedValue([{ path: "client/src/math.js", status: "added", additions: 3, deletions: 0, patch: "@@ -0,0 +1 @@\n+a" }]),
    getFileContent: jest.fn(async (_u, _r, p) => (p === "client/package.json" ? '{"devDependencies":{"vitest":"1"}}' : "export const a = 1;\n")),
  });
  const generate = jest.fn().mockResolvedValue({ code: "x\n" });
  const out = await buildPullRequestRemediationPreview({ userId: "u", repoUrl: "r", number: 1 }, { github, generate });
  expect(github.getFileContent).toHaveBeenCalledWith("u", "r", "client/package.json", "abc");
  expect(generate).toHaveBeenCalledWith(expect.objectContaining({ framework: "vitest", packageJson: expect.stringContaining("vitest") }));
  expect(out.proposals[0]).toMatchObject({ path: "client/src/math.test.js", framework: "vitest" });
});

test("preview warns and defaults to Jest when no framework is declared", async () => {
  const github = makeGithub({
    listTreePaths: jest.fn().mockResolvedValue({ paths: ["client/package.json"], truncated: false }),
    listPullRequestFiles: jest.fn().mockResolvedValue([{ path: "client/src/m.js", status: "added", additions: 3, deletions: 0, patch: "" }]),
    getFileContent: jest.fn(async (_u, _r, p) => (p.endsWith("package.json") ? '{"type":"module"}' : "export const a = 1;\n")),
  });
  const out = await buildPullRequestRemediationPreview({ userId: "u", repoUrl: "r", number: 1 }, { github, generate: jest.fn().mockResolvedValue({ code: "x\n" }) });
  expect(out.proposals[0].framework).toBe("jest");
  expect(out.warnings.join(" ")).toMatch(/No test framework detected/);
});

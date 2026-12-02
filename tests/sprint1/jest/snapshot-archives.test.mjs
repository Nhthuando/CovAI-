import { createRequire } from "node:module";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, jest, test } from "@jest/globals";
import { zipFiles } from "../../helpers/archive.mjs";

const requireFromServer = createRequire(new URL("../../../server/package.json", import.meta.url));
const unzipper = requireFromServer("unzipper");
const openFile = jest.fn((...args) => unzipper.Open.file(...args));
const tempRoot = fileURLToPath(new URL("../../.tmp/", import.meta.url));
let extractionDir;

jest.unstable_mockModule(requireFromServer.resolve("unzipper"), () => ({
  default: { ...unzipper, Open: { ...unzipper.Open, file: openFile } },
}));
jest.unstable_mockModule("../../../server/src/config/firebase.js", () => ({
  getBucket: jest.fn(),
}));
jest.unstable_mockModule("path", () => ({
  default: {
    ...path,
    resolve(...parts) {
      if (parts[0] === "uploads/temp") return path.join(tempRoot, "upload-middleware");
      if (parts[0] === "uploads/snapshots/snap-ignore") return extractionDir;
      return path.resolve(...parts);
    },
  },
}));

const { scanArchiveBomb } = await import("../../../server/src/middlewares/upload.middleware.js");
const { extractZipSnapshot } = await import("../../../server/src/services/zipExtraction.service.js");

test("TC_SNP_04 the archive scanner rejects an absolute entry path", async () => {
  openFile.mockResolvedValueOnce({ files: [{ path: path.resolve("outside.js"), type: "File" }] });
  await expect(scanArchiveBomb("fixture.zip", "fixture.zip"))
    .rejects.toThrow("Path traversal detected in archive.");
});

test("TC_SNP_17 snapshot extraction excludes node_modules and .git entries", async () => {
  await fs.mkdir(tempRoot, { recursive: true });
  const fixtureDir = await fs.mkdtemp(path.join(tempRoot, "snp17-"));
  try {
    const source = path.join(fixtureDir, "fixture.zip");
    extractionDir = path.join(fixtureDir, "extracted");
    await fs.writeFile(source, zipFiles({
      "index.js": "module.exports = 1;",
      "node_modules/example/index.js": "module.exports = 2;",
      ".git/HEAD": "ref: refs/heads/main",
    }));

    const output = await extractZipSnapshot("snap-ignore", "fixture.zip", source);
    const entries = await fs.readdir(output, { recursive: true, withFileTypes: true });
    const files = entries.filter((entry) => entry.isFile())
      .map((entry) => path.relative(output, path.join(entry.parentPath ?? entry.path, entry.name)));
    expect(files).toEqual(["index.js"]);
  } finally {
    await fs.rm(fixtureDir, { recursive: true, force: true });
    extractionDir = undefined;
  }
});

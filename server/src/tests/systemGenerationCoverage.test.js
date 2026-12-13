import { expect, it, jest } from "@jest/globals";
import fs from "node:fs";
import path from "node:path";
import { generationCoverageGaps } from "../services/systemGenerationCoverage.service.js";
import { snapshotIdentity } from "../services/systemAssessmentWorkspace.service.js";

it("uses only measured, current source locations and excludes report text", async () => {
  const temp = path.resolve(".covai-temp");
  fs.mkdirSync(temp, { recursive: true });
  const rootDir = fs.mkdtempSync(path.join(temp, "generation-coverage-"));
  try {
    const source = path.join(rootDir, "app.js");
    fs.writeFileSync(source, "export const state = 1;");
    const { sourceHash } = snapshotIdentity(rootDir);
    const file = {
      filePath: "app.js", uncoveredLines: [1, 2], uncoveredBranches: [{ line: 2 }],
      counters: { branches: { covered: 3, total: 4 } }, logs: "never included",
    };
    const model = {
      findFirst: jest.fn().mockResolvedValue({ id: "run", sourceHash }),
      findUnique: jest.fn().mockResolvedValue({ reportJson: { coverage: { tiers: {
        frontend: { status: "MEASURED", files: [file] },
        backend: { status: "INVALID", files: [file] },
      } } } }),
    };
    const input = { db: { systemTestAssessment: model }, snapshotId: "snap", framework: "playwright", executionMode: "full", rootDir };
    expect(await generationCoverageGaps(input)).toEqual([{ filePath: "app.js", missedBranches: 1, lines: [2, 1] }]);
    expect(model.findFirst.mock.calls[0][0].where).toEqual({
      snapshotId: "snap", runner: "playwright", status: "COMPLETED", executionMode: "full",
    });
    fs.writeFileSync(source, "export const state = 2;");
    expect(await generationCoverageGaps(input)).toEqual([]);
    expect(model.findUnique).toHaveBeenCalledTimes(1);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

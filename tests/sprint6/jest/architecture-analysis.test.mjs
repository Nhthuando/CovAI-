import { expect, jest, test } from "@jest/globals";
import { parse } from "@babel/parser";
import { mockGemini } from "../../helpers/sprint3-jest.mjs";
import { calculateComplexityFromAst } from "../../../server/src/services/cyclomaticCalculator.service.js";

test("TC_ARC_03 rejects corrupt stored architecture analysis", async () => {
  mockGemini();
  jest.unstable_mockModule("../../../server/src/config/prisma.js", () => ({
    default: {
      projectSnapshot: { findFirst: jest.fn().mockResolvedValue({ id: "s1", projectId: "p1" }) },
      projectStructureAnalysis: { findUnique: jest.fn().mockResolvedValue({ resultJson: "{" }) },
    },
  }));
  jest.unstable_mockModule("../../../server/src/services/projectAccess.service.js", () => ({
    membershipWhere: jest.fn(),
    resolveProjectAccess: jest.fn().mockResolvedValue({ project: { id: "p1" } }),
    withProjectGuard: jest.fn(),
    invalidateProjectAccessCache: jest.fn(),
  }));
  const previousDriver = process.env.PROJECT_STORAGE_DRIVER;
  process.env.PROJECT_STORAGE_DRIVER = "local";
  try {
    const { getProjectStructureAnalysis } = await import("../../../server/src/services/project.service.js");
    await expect(getProjectStructureAnalysis({ projectId: "p1", snapshotId: "s1", userId: "u1" }))
      .rejects.toThrow("Stored architecture analysis is invalid");
  } finally {
    if (previousDriver === undefined) delete process.env.PROJECT_STORAGE_DRIVER;
    else process.env.PROJECT_STORAGE_DRIVER = previousDriver;
  }
});

test("TC_CFGR_03 counts the supported decisions in a mixed Babel function", () => {
  const { program } = parse(`
    function classify(xs, mode, raw) {
      let n = 0;
      for (const x of xs) { if (x > 0 && x < 9) n++; }
      switch (mode) { case 'a': break; case 'b': break; default: break; }
      try { JSON.parse(raw); } catch (e) { n = -1; }
      return n ?? 0;
    }
  `);
  expect(calculateComplexityFromAst(program.body[0])).toEqual({ value: 8, decisionPoints: 7 });
});

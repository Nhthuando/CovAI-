import { expect, jest, test } from "@jest/globals";
import { mockGemini } from "../../helpers/sprint3-jest.mjs";
import { ServiceError } from "../../../server/src/utils/serviceError.js";

mockGemini();
process.env.COVAI_WORKER_ENABLED = "false";
const projectId = "prj_storefront";
const userId = "owner";
jest.unstable_mockModule("../../../server/src/config/prisma.js", () => ({
  default: {
    project: { findUnique: jest.fn().mockResolvedValue({ id: projectId, ownerId: userId }) },
    projectSnapshot: { findUnique: jest.fn(async ({ where }) => ({ id: where.id, projectId })) },
  },
}));
const workspacePath = "../../../server/src/utils/snapshotWorkspace.js";
const workspace = await import(workspacePath);
jest.unstable_mockModule(workspacePath, () => ({
  ...workspace,
  resolveSnapshotFile: () => { throw new ServiceError("Invalid file path", 400); },
}));
const { getSourceFileDiffService } = await import("../../../server/src/services/comparison.service.js");

test("TC_RGC_10 returns 404 when neither snapshot can resolve the source file", async () => {
  await expect(getSourceFileDiffService({
    projectId, userId, baselineSnapshotId: "snap-A", currentSnapshotId: "snap-B", filePath: "src/auth.js",
  })).rejects.toMatchObject({
    statusCode: 404, message: "File 'src/auth.js' not found in either snapshot",
  });
});

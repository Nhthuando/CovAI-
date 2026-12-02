import { jest, test, expect } from "@jest/globals";
import { inspectDockerAvailability } from "../../../server/src/services/dockerRunner.service.js";

test("TC_DOC_01 reports Docker runner availability diagnostics", () => {
  const fsImpl = { existsSync: () => false };
  for (const [platform, env, code] of [
    ["linux", { DISABLE_DOCKER_RUNNER: "true" }, "RUNNER_DISABLED"],
    ["win32", {}, "RUNNER_DISABLED"],
    ["linux", { DISABLE_DOCKER_RUNNER: "false" }, "DOCKER_SOCKET_MISSING"],
  ]) {
    expect(inspectDockerAvailability({ platform, env, fsImpl }).code).toBe(code);
  }
});

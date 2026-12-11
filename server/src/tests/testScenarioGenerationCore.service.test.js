import {
  buildCoveragePlan,
  buildGenerationContract,
  hashGenerationContract,
  resolveTestGenerationSetup,
  validateScenarioDrafts,
} from "../services/testScenarioGenerationCore.service.js";

describe("testScenarioGenerationCore", () => {
  test("uses CovAI's bundled Jest for a unit project without Jest", () => {
    const setup = resolveTestGenerationSetup({
      layer: "UNIT",
      detection: {
        supported: { unit: [] },
        unitPermutation: {
          permutation: "ZERO_TESTS_NO_DEPS",
          resolvedFramework: null,
          installedFrameworks: [],
          configuredFrameworks: [],
        },
      },
    });

    expect(setup.framework).toBe("jest");
    expect(setup.status).toBe("READY");
    expect(setup.provider).toBe("covai");
    expect(setup.readyForGeneration).toBe(true);
    expect(setup.readyForExecution).toBe(true);
    expect(setup.requiresUserConfirmation).toBe(false);
  });

  test("uses CovAI's bundled Jest when existing tests (node:test) have no Jest installed", () => {
    const setup = resolveTestGenerationSetup({
      layer: "UNIT",
      detection: {
        unitPermutation: {
          permutation: "HAS_TESTS_NO_DEPS",
          installedFrameworks: [],
          configuredFrameworks: [],
          resolvedFramework: "jest",
        },
      },
    });

    expect(setup.status).toBe("READY");
    expect(setup.provider).toBe("covai");
    expect(setup.readyForExecution).toBe(true);
  });

  test("keeps a project's own Jest unchanged (no covai provider)", () => {
    const setup = resolveTestGenerationSetup({
      layer: "UNIT",
      detection: {
        unitPermutation: {
          permutation: "HAS_TESTS_AND_DEPS",
          installedFrameworks: ["jest"],
          configuredFrameworks: ["jest"],
          resolvedFramework: "jest",
        },
      },
    });

    expect(setup.status).toBe("READY");
    expect(setup.provider).toBeUndefined();
    expect(setup.readyForExecution).toBe(true);
  });

  test("does not offer a CovAI fallback for vitest-only projects", () => {
    const setup = resolveTestGenerationSetup({
      layer: "UNIT",
      detection: {
        unitPermutation: {
          permutation: "HAS_TESTS_NO_DEPS",
          installedFrameworks: [],
          configuredFrameworks: [],
          resolvedFramework: "vitest",
        },
      },
    });

    expect(setup.framework).toBe("vitest");
    expect(setup.status).toBe("MISSING_DEPENDENCY");
    expect(setup.readyForExecution).toBe(false);
  });

  test("uses CovAI's bundled Jest and Supertest for existing scenarios without dependencies", () => {
    const setup = resolveTestGenerationSetup({
      layer: "INTEGRATION",
      detection: {
        hasDependencies: false,
        hasTestFiles: true,
        jestVersion: null,
        supertestFiles: ["tests/api.test.js"],
        supertest: { detected: true, hasDep: false, files: ["tests/api.test.js"] },
        permutation: "HAS_TESTS_NO_DEPS",
      },
    });

    expect(setup.framework).toBe("supertest");
    expect(setup.runner).toBe("jest");
    expect(setup.status).toBe("READY");
    expect(setup.provider).toBe("covai");
    expect(setup.readyForExecution).toBe(true);
  });

  test("blocks a manually selected unit framework that is not installed", () => {
    const setup = resolveTestGenerationSetup({
      layer: "UNIT",
      requestedFramework: "vitest",
      detection: {
        unitPermutation: {
          permutation: "HAS_TESTS_AND_DEPS",
          installedFrameworks: ["jest"],
          configuredFrameworks: ["jest"],
          resolvedFramework: "jest",
        },
      },
    });

    expect(setup.framework).toBe("vitest");
    expect(setup.status).toBe("MISSING_DEPENDENCY");
    expect(setup.readyForExecution).toBe(false);
  });

  test("falls back to the bundled runner unless the project has both Jest and Supertest", () => {
    const setup = resolveTestGenerationSetup({
      layer: "INTEGRATION",
      detection: {
        hasTestFiles: false,
        supertest: { hasDep: true, detected: true, files: [] },
        jestVersion: null,
      },
    });

    expect(setup.status).toBe("READY");
    expect(setup.provider).toBe("covai");
    expect(setup.readyForExecution).toBe(true);
  });

  test("builds a layer-specific coverage plan and stable contract hash", () => {
    const coveragePlan = buildCoveragePlan({
      layer: "UNIT",
      targets: [{ targetId: "createUser", missingCoverage: [{ id: "branch:invalid-email", technique: "BOUNDARY" }] }],
    });
    const contract = buildGenerationContract({
      layer: "UNIT",
      setup: { framework: "jest", runner: "jest" },
      targets: [{ targetId: "createUser" }],
      coveragePlan,
      sourceRevision: "rev-1",
    });

    expect(coveragePlan.items[0]).toMatchObject({ targetId: "createUser", technique: "BOUNDARY" });
    expect(hashGenerationContract(contract)).toHaveLength(64);
  });

  test("rejects drafts that are unbound, duplicated or placeholders", () => {
    const result = validateScenarioDrafts([
      { layer: "UNIT", targetIds: ["createUser"], title: "rejects invalid email", generatedCode: "test('x',()=>expect(true).toBe(true))" },
      { layer: "UNIT", targetIds: ["createUser"], title: "rejects invalid email", generatedCode: "test.skip('x',()=>{})" },
      { layer: "UNIT", targetIds: ["other"], title: "other target", generatedCode: "test('x',()=>expect(1).toBe(1))" },
    ], { layer: "UNIT", targetIds: ["createUser"] });

    expect(result.valid).toBe(false);
    expect(result.errors.map((error) => error.code)).toEqual(expect.arrayContaining([
      "PLACEHOLDER_OR_SKIPPED_TEST",
      "TARGET_UNBOUND",
      "DUPLICATE_SCENARIO_KEY",
    ]));
  });
});

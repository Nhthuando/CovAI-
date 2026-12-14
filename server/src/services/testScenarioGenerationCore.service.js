import crypto from "node:crypto";
import {
  buildScenarioKey,
  normalizeScenarioDraft,
  normalizeScenarioText,
  TEST_SCENARIO_LAYERS,
  TEST_SETUP_STATUS,
} from "../../../shared/testScenarioContract.js";
import {
  detectCoverageFrameworks,
  resolveUnitFrameworkForFile,
} from "./coverageFramework.service.js";

const FRAMEWORKS = Object.freeze({
  UNIT: ["jest", "vitest"],
  INTEGRATION: ["supertest"],
  SYSTEM: ["playwright", "cypress"],
});

const RUNNERS = Object.freeze({
  jest: "jest",
  vitest: "vitest",
  supertest: "jest",
  playwright: "playwright",
  cypress: "cypress",
});

const normalizeLayer = (layer) => {
  const value = String(layer || "").trim().toUpperCase();
  if (!Object.values(TEST_SCENARIO_LAYERS).includes(value)) {
    const error = new Error(`Unsupported test scenario layer: ${layer}`);
    error.code = "UNSUPPORTED_SCENARIO_LAYER";
    error.statusCode = 400;
    throw error;
  }
  return value;
};

const hasUnitDependencies = (detection, framework = null) => {
  const permutation = detection?.unitPermutation;
  if (permutation) {
    if (framework && ["jest", "vitest"].includes(framework)) {
      return Boolean(
        permutation.installedFrameworks?.includes(framework) ||
          permutation.configuredFrameworks?.includes(framework),
      );
    }
    return Boolean(
      permutation.installedFrameworks?.length ||
        permutation.configuredFrameworks?.length,
    );
  }
  return Boolean(
      (detection?.supported?.unit || []).length,
  );
};

const hasUnitTests = (detection) =>
  detection?.unitPermutation?.permutation === "HAS_TESTS_AND_DEPS" ||
  detection?.unitPermutation?.permutation === "HAS_TESTS_NO_DEPS";

const setupFromEvidence = ({ layer, framework, hasDependencies, hasTests, requested }) => {
  if (requested && !FRAMEWORKS[layer].includes(framework)) {
    return {
      status: TEST_SETUP_STATUS.UNSUPPORTED,
      readyForGeneration: false,
      readyForExecution: false,
      requiresUserConfirmation: true,
    };
  }
  // Projects without their own Jest (or Supertest) run on the copies bundled with CovAI; nothing is
  // written into the user's package.json. Vitest has no bundled fallback.
  const bundledRunner =
    (layer === TEST_SCENARIO_LAYERS.UNIT && framework === "jest") ||
    (layer === TEST_SCENARIO_LAYERS.INTEGRATION && framework === "supertest");
  if (bundledRunner && !hasDependencies) {
    return {
      status: TEST_SETUP_STATUS.READY,
      provider: "covai",
      readyForGeneration: true,
      readyForExecution: true,
      requiresUserConfirmation: false,
    };
  }
  if (hasTests && !hasDependencies) {
    return {
      status: TEST_SETUP_STATUS.MISSING_DEPENDENCY,
      readyForGeneration: true,
      readyForExecution: false,
      requiresUserConfirmation: true,
    };
  }
  if (!hasDependencies) {
    return {
      status: TEST_SETUP_STATUS.RECOMMENDED,
      readyForGeneration: true,
      readyForExecution: false,
      requiresUserConfirmation: true,
    };
  }
  return {
    status: TEST_SETUP_STATUS.READY,
    readyForGeneration: true,
    readyForExecution: true,
    requiresUserConfirmation: false,
  };
};

/**
 * Resolves one generation setup for all three test layers.
 * Detection evidence is returned with the decision so the UI can explain why
 * a framework was selected and why execution may be blocked.
 */
export const resolveTestGenerationSetup = ({
  layer: rawLayer,
  rootDir = null,
  targetPath = null,
  requestedFramework = null,
  detection: suppliedDetection = null,
} = {}) => {
  const layer = normalizeLayer(rawLayer);
  const detection = suppliedDetection || (rootDir ? detectCoverageFrameworks(rootDir) : {});
  const requested = String(requestedFramework || "").trim().toLowerCase();
  let framework;
  let hasDependencies = false;
  let hasTests = false;
  let evidence = {};

  if (layer === TEST_SCENARIO_LAYERS.UNIT) {
    const supported = detection.supported?.unit || [];
    framework = ["jest", "vitest"].includes(requested)
      ? requested
      : targetPath
        ? resolveUnitFrameworkForFile(rootDir, targetPath, { fallbackFramework: detection.unitPermutation?.resolvedFramework || "jest" })
        : detection.unitPermutation?.resolvedFramework || "jest";
    hasDependencies = hasUnitDependencies(detection, framework);
    hasTests = hasUnitTests(detection);
    evidence = {
      supported,
      installed: detection.unitPermutation?.installedFrameworks || [],
      configured: detection.unitPermutation?.configuredFrameworks || [],
      testSyntax: detection.unitPermutation?.inferredFrameworks || [],
      permutation: detection.unitPermutation?.permutation || "ZERO_TESTS_NO_DEPS",
    };
  } else if (layer === TEST_SCENARIO_LAYERS.INTEGRATION) {
    const integration = detection.permutationDetails ? detection : detection.integration || detection;
    framework = requested || integration.targetFramework || integration.framework || "supertest";
    if (!["supertest"].includes(framework)) framework = "supertest";
    hasDependencies = Boolean(
      integration.supertest?.hasDep &&
        (integration.jestVersion || integration.jest?.hasDep),
    );
    hasTests = Boolean(integration.supertestFiles?.length || integration.supertest?.files?.length || integration.hasTestFiles);
    evidence = {
      supported: ["supertest"],
      runner: "jest",
      installed: [
        ...(integration.jestVersion || integration.jest?.hasDep ? ["jest"] : []),
        ...(integration.supertest?.hasDep ? ["supertest"] : []),
      ],
      files: integration.supertestFiles || integration.supertest?.files || [],
      permutation: integration.permutation || integration.permutationDetails?.permutation || null,
    };
  } else {
    const system = detection;
    framework = ["playwright", "cypress"].includes(requested)
      ? requested
      : String(system.recommendedFramework || system.inferredFramework || "playwright").toLowerCase();
    if (!["playwright", "cypress"].includes(framework)) framework = "playwright";
    const permutation = system.systemPermutation;
    hasDependencies = Boolean(
      permutation
        ? permutation.installedFrameworks?.includes(framework) || permutation.configuredFrameworks?.includes(framework)
        : system.hasDependencies ||
          system.installedFrameworks?.some((value) => String(value).toLowerCase() === framework) ||
          system.frameworks?.some((value) => String(value.name).toLowerCase() === framework && (value.packageVersion || value.configPath)),
    );
    hasTests = Boolean(
      permutation
        ? ["HAS_TESTS_AND_DEPS", "HAS_TESTS_NO_DEPS"].includes(permutation.permutation)
        : system.hasTestFiles || system.totalFilesCount > 0,
    );
    evidence = {
      supported: ["playwright", "cypress"],
      installed: permutation?.installedFrameworks || system.installedFrameworks || [],
      configured: permutation?.configuredFrameworks || system.configuredFrameworks || [],
      files: system.allTestFiles || [],
      permutation: permutation?.permutation || system.permutation || "ZERO_TESTS_NO_DEPS",
    };
  }

  const status = setupFromEvidence({ layer, framework, hasDependencies, hasTests, requested });
  const recommendation = requested || framework;
  return {
    layer,
    framework,
    runner: RUNNERS[framework] || framework,
    recommendation,
    fallback: layer === TEST_SCENARIO_LAYERS.UNIT ? "jest" : layer === TEST_SCENARIO_LAYERS.INTEGRATION ? "supertest" : "playwright",
    evidence,
    hasDependencies,
    hasTests,
    ...status,
  };
};

export const buildCoveragePlan = ({ layer: rawLayer, targets = [], targetCoverage = null } = {}) => {
  const layer = normalizeLayer(rawLayer);
  const items = [];
  for (const target of Array.isArray(targets) ? targets : []) {
    const targetId = String(target.targetId || target.id || target.symbol || target.endpoint || target.screen || "target").trim();
    const current = target.currentCoverage || target.coverage || {};
    const missing = Array.isArray(target.missingCoverage)
      ? target.missingCoverage
      : Array.isArray(target.missing) ? target.missing : [];
    for (const item of missing) {
      const value = typeof item === "string" ? { id: item } : item || {};
      const id = String(value.id || value.key || `${targetId}:${items.length + 1}`).trim();
      items.push({
        id,
        targetId,
        layer,
        kind: String(value.kind || value.type || "BEHAVIOR").toUpperCase(),
        description: String(value.description || value.condition || value.name || id),
        technique: String(value.technique || "DIRECT").toUpperCase(),
        currentCoverage: current,
        targetCoverage: target.targetCoverage ?? targetCoverage ?? null,
        priority: value.priority || target.priority || "MEDIUM",
      });
    }
  }
  return {
    version: 1,
    layer,
    targetCount: new Set(items.map((item) => item.targetId)).size,
    itemCount: items.length,
    items,
  };
};

export const buildGenerationContract = ({
  layer,
  setup,
  targets = [],
  coveragePlan = null,
  existingScenarios = [],
  sourceRevision = null,
} = {}) => ({
  version: 1,
  layer: normalizeLayer(layer),
  framework: setup?.framework || null,
  runner: setup?.runner || null,
  setup: setup || null,
  targets,
  coveragePlan: coveragePlan || buildCoveragePlan({ layer, targets }),
  existingScenarios,
  sourceRevision,
});

export const validateScenarioDrafts = (drafts, { layer, targetIds = [], requireCode = true } = {}) => {
  const normalizedLayer = normalizeLayer(layer);
  const allowedTargets = new Set(targetIds.map((value) => String(value)));
  const seen = new Set();
  const errors = [];
  const normalized = [];
  for (const [index, raw] of (Array.isArray(drafts) ? drafts : []).entries()) {
    const draft = normalizeScenarioDraft(raw, { layer: normalizedLayer });
    if (draft.layer !== normalizedLayer) errors.push({ index, code: "LAYER_MISMATCH" });
    if (!draft.title || draft.title === "Untitled scenario") errors.push({ index, code: "TITLE_REQUIRED" });
    if (allowedTargets.size && !draft.targetIds.some((id) => allowedTargets.has(id))) errors.push({ index, code: "TARGET_UNBOUND", targetIds: draft.targetIds });
    if (requireCode && typeof raw?.generatedCode !== "string" && typeof raw?.code !== "string") errors.push({ index, code: "CODE_REQUIRED" });
    if (seen.has(draft.scenarioKey)) errors.push({ index, code: "DUPLICATE_SCENARIO_KEY", scenarioKey: draft.scenarioKey });
    seen.add(draft.scenarioKey);
    if (/expect\s*\(\s*true\s*\)\.toBe\(\s*true\s*\)|TODO|\.skip\s*\(|xit\s*\(|xtest\s*\(/i.test(String(raw?.generatedCode || raw?.code || ""))) {
      errors.push({ index, code: "PLACEHOLDER_OR_SKIPPED_TEST" });
    }
    normalized.push({ ...draft, generatedCode: raw?.generatedCode || raw?.code || "" });
  }
  return { valid: errors.length === 0, errors, drafts: normalized };
};

export const hashGenerationContract = (contract) =>
  crypto.createHash("sha256").update(JSON.stringify(contract)).digest("hex");

export const scenarioTargetId = ({ layer, target = {} } = {}) =>
  `${String(layer || "UNKNOWN").toUpperCase()}:${normalizeScenarioText(target.id || target.targetId || target.symbol || target.endpoint || target.screen || "target")}`;

export { buildScenarioKey };

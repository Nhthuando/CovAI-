/**
 * Canonical vocabulary shared by Unit, Integration and System test workspaces.
 * A scenario definition is intentionally separate from a TestRun execution row.
 */
export const TEST_SCENARIO_LAYERS = Object.freeze({
  UNIT: "UNIT",
  INTEGRATION: "INTEGRATION",
  SYSTEM: "SYSTEM",
});

export const TEST_SCENARIO_LIFECYCLE = Object.freeze({
  DRAFT: "DRAFT",
  APPLIED: "APPLIED",
  EXECUTED: "EXECUTED",
  VERIFIED: "VERIFIED",
  FAILED: "FAILED",
  BLOCKED: "BLOCKED",
});

export const TEST_SETUP_STATUS = Object.freeze({
  READY: "READY",
  RECOMMENDED: "RECOMMENDED",
  MISSING_DEPENDENCY: "MISSING_DEPENDENCY",
  USER_CONFIRMATION_REQUIRED: "USER_CONFIRMATION_REQUIRED",
  UNSUPPORTED: "UNSUPPORTED",
});

export const normalizeScenarioText = (value) =>
  String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\\/]+/g, "/")
    .replace(/\s+/g, " ");

export const buildScenarioKey = ({ layer, targetId, title, category = "" }) => {
  const normalizedLayer = normalizeScenarioText(layer || "UNKNOWN").toUpperCase();
  const normalizedTarget = normalizeScenarioText(targetId || "unbound");
  const normalizedCategory = normalizeScenarioText(category || "general");
  const normalizedTitle = normalizeScenarioText(title || "untitled");
  return `${normalizedLayer}:${normalizedTarget}:${normalizedCategory}:${normalizedTitle}`;
};

export const normalizeScenarioLifecycle = (value, fallback = TEST_SCENARIO_LIFECYCLE.DRAFT) => {
  const normalized = String(value || "").trim().toUpperCase();
  return Object.values(TEST_SCENARIO_LIFECYCLE).includes(normalized)
    ? normalized
    : fallback;
};

export const normalizeScenarioDraft = (draft = {}, defaults = {}) => {
  const layer = String(draft.layer || defaults.layer || "").trim().toUpperCase();
  const title = String(draft.title || draft.testName || draft.name || "Untitled scenario").trim();
  const targetIds = Array.from(
    new Set(
      (Array.isArray(draft.targetIds) ? draft.targetIds : [draft.targetId || defaults.targetId])
        .filter(Boolean)
        .map((value) => String(value).trim()),
    ),
  );
  const scenarioKey = draft.scenarioKey || buildScenarioKey({
    layer,
    targetId: targetIds[0] || defaults.targetId,
    title,
    category: draft.category,
  });

  return {
    ...draft,
    scenarioId: String(draft.scenarioId || scenarioKey),
    scenarioKey,
    layer,
    targetIds,
    title,
    category: String(draft.category || "GENERAL").trim().toUpperCase(),
    technique: String(draft.technique || "DIRECT").trim().toUpperCase(),
    lifecycle: normalizeScenarioLifecycle(draft.lifecycle),
    framework: String(draft.framework || defaults.framework || "").trim().toLowerCase() || null,
    origin: String(draft.origin || defaults.origin || "AI").trim().toUpperCase(),
    coveredRequirements: Array.isArray(draft.coveredRequirements) ? draft.coveredRequirements : [],
    preconditions: Array.isArray(draft.preconditions) ? draft.preconditions : [],
    inputs: Array.isArray(draft.inputs) ? draft.inputs : [],
    actions: Array.isArray(draft.actions) ? draft.actions : [],
    expected: Array.isArray(draft.expected) ? draft.expected : [],
  };
};

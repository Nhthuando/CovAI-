export const TEST_GENERATION_MODE_KEY = "covai_test_generation_mode";
export const TEST_GENERATION_MODE_EVENT = "covai:test-generation-mode-changed";

export const TEST_GENERATION_MODES = Object.freeze({
  FAST: "fast",
  FULL: "full",
});

export function getTestGenerationMode() {
  try {
    return localStorage.getItem(TEST_GENERATION_MODE_KEY) === TEST_GENERATION_MODES.FULL
      ? TEST_GENERATION_MODES.FULL
      : TEST_GENERATION_MODES.FAST;
  } catch (error) {
    console.warn("[TestGenerationPreferences] Could not read saved mode:", error);
    return TEST_GENERATION_MODES.FAST;
  }
}

export function setTestGenerationMode(mode) {
  const nextMode = mode === TEST_GENERATION_MODES.FULL
    ? TEST_GENERATION_MODES.FULL
    : TEST_GENERATION_MODES.FAST;
  try {
    localStorage.setItem(TEST_GENERATION_MODE_KEY, nextMode);
    window.dispatchEvent(new CustomEvent(TEST_GENERATION_MODE_EVENT, {
      detail: { mode: nextMode },
    }));
  } catch (error) {
    console.warn("[TestGenerationPreferences] Could not persist mode:", error);
  }
  return nextMode;
}

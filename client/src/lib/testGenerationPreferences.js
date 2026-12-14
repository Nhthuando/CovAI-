export const TEST_GENERATION_MODE_KEY = "covai_test_generation_mode";
export const TEST_GENERATION_MODE_EVENT = "covai:test-generation-mode-changed";

export const TEST_GENERATION_MODES = Object.freeze({
  FAST: "fast",
  FULL: "full",
});

// Full runs and repairs the generated tests, which is what raises coverage, so it is the default.
// Fast stays available as an explicit choice in Settings.
export function getTestGenerationMode() {
  try {
    return localStorage.getItem(TEST_GENERATION_MODE_KEY) === TEST_GENERATION_MODES.FAST
      ? TEST_GENERATION_MODES.FAST
      : TEST_GENERATION_MODES.FULL;
  } catch (error) {
    console.warn("[TestGenerationPreferences] Could not read saved mode:", error);
    return TEST_GENERATION_MODES.FULL;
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

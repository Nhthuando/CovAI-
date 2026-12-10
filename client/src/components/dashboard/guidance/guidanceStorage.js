const TOUR_STORAGE_PREFIX = "covai_tour_seen_v1_";
const ONBOARDING_COMPLETED_KEY = "__completed";
const MANUAL_REPLAY_KEY = "covai_tour_manual_replay_v1";
export const GUIDANCE_RESET_EVENT = "covai:guidance-reset";

function getDefaultStorage() {
  return typeof window !== "undefined" ? window.localStorage : null;
}

function storageKey(userId) {
  return `${TOUR_STORAGE_PREFIX}${userId || "anon"}`;
}

export function loadSeenTours(userId, storage = getDefaultStorage()) {
  if (!storage) return {};
  try {
    const raw = storage.getItem(storageKey(userId));
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function hasSeenTour(userId, tourKey, storage) {
  if (!tourKey) return true;
  const seen = loadSeenTours(userId, storage);
  return Boolean(seen[tourKey]);
}

export function hasCompletedOnboardingGuidance(userId, storage = getDefaultStorage()) {
  const seen = loadSeenTours(userId, storage);
  if (seen[ONBOARDING_COMPLETED_KEY]) return true;
  return Object.values(seen).some(Boolean);
}

export function isManualGuidanceReplay(storage = getDefaultStorage()) {
  if (!storage) return false;
  try {
    return storage.getItem(MANUAL_REPLAY_KEY) === "1";
  } catch {
    return false;
  }
}

export function markTourSeen(userId, tourKey, storage = getDefaultStorage()) {
  if (!storage || !tourKey) return;
  try {
    const next = { ...loadSeenTours(userId, storage), [tourKey]: true };
    storage.setItem(storageKey(userId), JSON.stringify(next));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export function markOnboardingGuidanceCompleted(userId, storage = getDefaultStorage()) {
  if (!storage || !userId) return;
  try {
    const next = {
      ...loadSeenTours(userId, storage),
      [ONBOARDING_COMPLETED_KEY]: true,
    };
    storage.setItem(storageKey(userId), JSON.stringify(next));
    storage.removeItem(MANUAL_REPLAY_KEY);
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export function resetGuidanceTours(storage = getDefaultStorage()) {
  if (!storage) return;
  try {
    const keysToDelete = [];
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key && key.startsWith(TOUR_STORAGE_PREFIX)) {
        keysToDelete.push(key);
      }
    }
    keysToDelete.forEach((key) => storage.removeItem(key));
    storage.setItem(MANUAL_REPLAY_KEY, "1");
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
      window.dispatchEvent(new Event(GUIDANCE_RESET_EVENT));
    }
  } catch {
    // Ignore storage access errors
  }
}

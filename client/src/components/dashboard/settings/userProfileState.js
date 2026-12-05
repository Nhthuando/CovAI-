/**
 * Pure state and async-read helpers for UserProfile avatar & form persistence.
 * Keeps React StrictMode double-fetches, file-read races, and dirty field edits
 * deterministic and unit-testable outside a DOM environment.
 */

export function normalizeLoadedProfile(data) {
  return {
    name: data?.name || "",
    email: data?.email || "",
    jobTitle: data?.jobTitle || "",
    bio: data?.bio || "",
    avatarUrl: data?.avatarUrl || "",
  };
}

/**
 * Merges a freshly fetched profile into local form state without clobbering
 * fields the user has already edited (such as an uploaded or removed avatar).
 */
export function mergeInitialFetchIntoProfile(
  prevProfile,
  loadedProfile,
  dirtyFields = new Set(),
) {
  const dirty =
    dirtyFields instanceof Set ? dirtyFields : new Set(dirtyFields || []);

  return {
    name: dirty.has("name") ? prevProfile.name : loadedProfile.name,
    email: dirty.has("email") ? prevProfile.email : loadedProfile.email,
    jobTitle: dirty.has("jobTitle")
      ? prevProfile.jobTitle
      : loadedProfile.jobTitle,
    bio: dirty.has("bio") ? prevProfile.bio : loadedProfile.bio,
    avatarUrl: dirty.has("avatarUrl")
      ? prevProfile.avatarUrl
      : loadedProfile.avatarUrl,
  };
}

/**
 * Reads a File/Blob into a base64 data URL using FileReader (or an injected
 * FileReader constructor for testing).
 */
export function readFileAsDataUrl(file, FileReaderImpl = globalThis.FileReader) {
  if (!file) {
    return Promise.resolve("");
  }
  if (typeof FileReaderImpl !== "function") {
    return Promise.reject(
      new Error("FileReader is unavailable in this environment."),
    );
  }

  return new Promise((resolve, reject) => {
    const reader = new FileReaderImpl();
    reader.onload = (event) => {
      resolve(typeof event?.target?.result === "string" ? event.target.result : "");
    };
    reader.onerror = () => {
      reject(
        reader.error || new Error("Failed to read selected avatar image file."),
      );
    };
    reader.onabort = () => {
      reject(new Error("Reading the selected avatar image was aborted."));
    };
    reader.readAsDataURL(file);
  });
}

/**
 * Awaits any in-flight avatar FileReader promise before saving, ignoring stale
 * reads if the user subsequently clicked Remove, Cancel, or chose another file.
 */
export async function resolvePendingAvatarForSave({
  currentAvatarUrl = "",
  pendingRead = null,
  getCurrentSeq,
}) {
  if (!pendingRead || !pendingRead.promise) {
    return {
      avatarUrl: currentAvatarUrl,
      resolvedFromPending: false,
    };
  }

  const dataUrl = await pendingRead.promise;
  const activeSeq = typeof getCurrentSeq === "function" ? getCurrentSeq() : pendingRead.seq;

  if (activeSeq !== pendingRead.seq) {
    return {
      avatarUrl: currentAvatarUrl,
      resolvedFromPending: false,
    };
  }

  return {
    avatarUrl: dataUrl,
    resolvedFromPending: true,
  };
}

export async function resolveProfileForSave({
  getLatestProfile,
  initialProfile,
  initialFetchPromise = null,
  dirtyFields = new Set(),
}) {
  let baseProfile = getLatestProfile();
  let loadedInitial = initialProfile;

  if (!loadedInitial && initialFetchPromise) {
    const fetched = await initialFetchPromise;
    if (fetched) {
      loadedInitial = fetched;
      baseProfile = mergeInitialFetchIntoProfile(
        getLatestProfile(),
        fetched,
        dirtyFields,
      );
    }
  }

  return {
    profile: baseProfile,
    loadedInitial,
  };
}

export function buildProfileUpdatePayload(profile, avatarUrlOverride) {
  const avatarUrl =
    avatarUrlOverride !== undefined ? avatarUrlOverride : profile?.avatarUrl || "";

  return {
    name: String(profile?.name || "").trim(),
    jobTitle: profile?.jobTitle || "",
    bio: profile?.bio || "",
    avatarUrl: avatarUrl || "",
  };
}

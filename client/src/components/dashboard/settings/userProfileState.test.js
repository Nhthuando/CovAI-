import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeLoadedProfile,
  mergeInitialFetchIntoProfile,
  readFileAsDataUrl,
  resolvePendingAvatarForSave,
  resolveProfileForSave,
  buildProfileUpdatePayload,
} from "./userProfileState.js";

test("TC_PROF_03: mergeInitialFetchIntoProfile preserves dirty uploaded avatar when StrictMode fetch resolves late", () => {
  const uploadedPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const prev = {
    name: "",
    email: "",
    jobTitle: "",
    bio: "",
    avatarUrl: uploadedPng,
  };
  const loaded = normalizeLoadedProfile({
    name: "Dinh Nguyen",
    email: "dinh@covai.dev",
    jobTitle: "QA Engineer",
    bio: "Testing profile",
    avatarUrl: null,
  });

  const merged = mergeInitialFetchIntoProfile(
    prev,
    loaded,
    new Set(["avatarUrl"]),
  );

  assert.equal(merged.avatarUrl, uploadedPng);
  assert.equal(merged.name, "Dinh Nguyen");
  assert.equal(merged.email, "dinh@covai.dev");
  assert.equal(merged.jobTitle, "QA Engineer");
});

test("TC_PROF_04: mergeInitialFetchIntoProfile preserves dirty cleared avatar when initial fetch still has old avatar", () => {
  const prev = {
    name: "Dinh Nguyen",
    email: "dinh@covai.dev",
    jobTitle: "",
    bio: "",
    avatarUrl: "",
  };
  const loaded = normalizeLoadedProfile({
    name: "Dinh Nguyen",
    email: "dinh@covai.dev",
    avatarUrl: "data:image/png;base64,OLDPNG",
  });

  const merged = mergeInitialFetchIntoProfile(
    prev,
    loaded,
    new Set(["avatarUrl"]),
  );

  assert.equal(merged.avatarUrl, "");
});

test("TC_PROF_03: resolvePendingAvatarForSave awaits in-flight FileReader before PATCH payload is built", async () => {
  let resolveReader;
  const pendingPromise = new Promise((resolve) => {
    resolveReader = resolve;
  });
  let currentSeq = 1;

  const savePromise = resolvePendingAvatarForSave({
    currentAvatarUrl: "",
    pendingRead: { seq: 1, promise: pendingPromise },
    getCurrentSeq: () => currentSeq,
  });

  const expectedDataUrl = "data:image/png;base64,FRESH_PNG_BYTES";
  resolveReader(expectedDataUrl);

  const resolved = await savePromise;
  assert.equal(resolved.resolvedFromPending, true);
  assert.equal(resolved.avatarUrl, expectedDataUrl);

  const payload = buildProfileUpdatePayload(
    { name: " Dinh Nguyen ", jobTitle: "QA", bio: "", avatarUrl: "" },
    resolved.avatarUrl,
  );
  assert.equal(payload.name, "Dinh Nguyen");
  assert.equal(payload.avatarUrl, expectedDataUrl);
});

test("TC_PROF_04: resolvePendingAvatarForSave discards stale FileReader result if user clicked Remove or chose another file", async () => {
  let resolveOldRead;
  const oldPromise = new Promise((resolve) => {
    resolveOldRead = resolve;
  });
  let currentSeq = 1;

  const savePromise = resolvePendingAvatarForSave({
    currentAvatarUrl: "",
    pendingRead: { seq: 1, promise: oldPromise },
    getCurrentSeq: () => currentSeq,
  });

  // User clicks Remove -> increments sequence
  currentSeq = 2;
  resolveOldRead("data:image/png;base64,STALE_PNG");

  const resolved = await savePromise;
  assert.equal(resolved.resolvedFromPending, false);
  assert.equal(resolved.avatarUrl, "");
});

test("readFileAsDataUrl resolves data URL from FileReader and surfaces errors cleanly", async () => {
  class MockFileReaderSuccess {
    readAsDataURL(file) {
      queueMicrotask(() => {
        this.onload?.({ target: { result: `data:image/png;base64,${file.content}` } });
      });
    }
  }

  const result = await readFileAsDataUrl(
    { content: "AAAA" },
    MockFileReaderSuccess,
  );
  assert.equal(result, "data:image/png;base64,AAAA");

  class MockFileReaderFailure {
    readAsDataURL() {
      queueMicrotask(() => {
        this.error = new Error("disk read failure");
        this.onerror?.();
      });
    }
  }

  await assert.rejects(
    readFileAsDataUrl({ content: "BAD" }, MockFileReaderFailure),
    /disk read failure/,
  );
});

test("TC_PROF_03: resolveProfileForSave awaits initial profile fetch when Save is clicked early, preserving uploaded avatar", async () => {
  const uploadedPng = "data:image/png;base64,EARLY_UPLOAD";
  let currentProfile = {
    name: "",
    email: "",
    jobTitle: "",
    bio: "",
    avatarUrl: uploadedPng,
  };
  const dirtyFields = new Set(["avatarUrl"]);

  let resolveFetch;
  const initialFetchPromise = new Promise((resolve) => {
    resolveFetch = resolve;
  });

  const saveResultPromise = resolveProfileForSave({
    getLatestProfile: () => currentProfile,
    initialProfile: null,
    initialFetchPromise,
    dirtyFields,
  });

  resolveFetch({
    name: "Dinh Nguyen",
    email: "dinh@covai.dev",
    jobTitle: "QA Lead",
    bio: "Profile bio",
    avatarUrl: "",
  });

  const resolved = await saveResultPromise;
  assert.equal(resolved.profile.name, "Dinh Nguyen");
  assert.equal(resolved.profile.jobTitle, "QA Lead");
  assert.equal(resolved.profile.avatarUrl, uploadedPng);
});

// The server rejects a whole apply batch when one draft was generated against an older workspace
// revision, so drafts that can no longer be applied are left out instead of blocking the others.

const revisionOf = (draft) => {
  const revision = draft?.proposalBase?.workspaceRevision;
  return Number.isSafeInteger(revision) ? revision : null;
};

const isApplied = (draft) =>
  Boolean(draft?.applied) || ["PASSED", "APPLIED"].includes(draft?.status);

/** A draft without a recorded revision is never treated as outdated. */
export function isOutdatedDraft(draft, workspaceRevision) {
  const revision = revisionOf(draft);
  return (
    revision !== null &&
    Number.isSafeInteger(workspaceRevision) &&
    revision < workspaceRevision
  );
}

/** Splits drafts by the newest revision known from the server or from the drafts themselves. */
export function splitDraftsByFreshness(drafts, workspaceRevision = null) {
  const newest = Math.max(
    Number.isSafeInteger(workspaceRevision) ? workspaceRevision : 0,
    ...drafts.map((draft) => revisionOf(draft) ?? 0),
  );
  const current = [];
  const outdated = [];
  for (const draft of drafts) {
    (isOutdatedDraft(draft, newest) ? outdated : current).push(draft);
  }
  return { current, outdated };
}

/** Removes outdated drafts that were never applied. Returns the same map when nothing changes. */
export function pruneOutdatedDrafts(map, workspaceRevision) {
  if (!map || !Number.isSafeInteger(workspaceRevision)) return map;
  let changed = false;
  const next = {};
  for (const [file, drafts] of Object.entries(map)) {
    if (!Array.isArray(drafts)) {
      next[file] = drafts;
      continue;
    }
    const kept = drafts.filter(
      (draft) => isApplied(draft) || !isOutdatedDraft(draft, workspaceRevision),
    );
    if (kept.length === drafts.length) {
      next[file] = drafts;
      continue;
    }
    changed = true;
    if (kept.length > 0) next[file] = kept;
  }
  return changed ? next : map;
}

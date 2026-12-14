/**
 * Normalizes a GitHub repository URL for safe equality comparisons across
 * trailing slashes, `.git` suffixes, embedded credentials, and owner/repo casing.
 */
export function normalizeGithubRepoUrlForMatch(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return "";
  const stripped = rawUrl
    .trim()
    .replace(/https:\/\/[^@\s]+@github\.com\//gi, "https://github.com/");
  const match = stripped.match(
    /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i,
  );
  if (!match) return "";
  return `https://github.com/${match[1].toLowerCase()}/${match[2].toLowerCase()}`;
}

function isDuplicateProjectError(err) {
  if (!err) return false;
  if (err.status === 409) return true;
  const msg = String(err.message || "");
  return /already exists|duplicate/i.test(msg);
}

function buildOwnerScopedName(owner, repoName, suffix = null) {
  const safeOwner = String(owner || "github")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = safeOwner ? `${safeOwner}-${repoName}` : `${repoName}-import`;
  return suffix ? `${base}-${suffix}` : base;
}

/**
 * Resolves the target CovAI project for a GitHub import without ever overwriting
 * an existing owned project linked to a different repository or an invited project.
 */
export async function resolveImportProjectTarget({
  createProject,
  getProjects,
  currentUserId = null,
  owner,
  repoName,
  repoUrl,
}) {
  const targetUrl = normalizeGithubRepoUrlForMatch(repoUrl);

  try {
    const created = await createProject({ name: repoName, repoUrl });
    return {
      projectId: created.data.id,
      createdNewProject: true,
      reusedExisting: false,
      resolvedName: repoName,
    };
  } catch (createErr) {
    if (!isDuplicateProjectError(createErr)) {
      throw createErr;
    }

    const res = await getProjects();
    const projects = Array.isArray(res?.projects) ? res.projects : [];
    const ownedProjects = projects.filter(
      (p) => p?.isOwner === true || (currentUserId && p?.ownerId === currentUserId),
    );

    if (targetUrl) {
      const sameRepoProject = ownedProjects.find(
        (p) => normalizeGithubRepoUrlForMatch(p?.repoUrl) === targetUrl,
      );
      if (sameRepoProject) {
        return {
          projectId: sameRepoProject.id,
          createdNewProject: false,
          reusedExisting: true,
          resolvedName: sameRepoProject.name,
        };
      }
    }

    const takenNames = new Set(
      ownedProjects.map((p) => String(p?.name || "").trim().toLowerCase()).filter(Boolean),
    );
    takenNames.add(String(repoName || "").trim().toLowerCase());

    let candidateName = buildOwnerScopedName(owner, repoName);
    let suffix = 2;
    while (takenNames.has(candidateName.toLowerCase()) && suffix <= 50) {
      candidateName = buildOwnerScopedName(owner, repoName, suffix);
      suffix += 1;
    }

    const fallbackCreated = await createProject({
      name: candidateName,
      repoUrl,
    });
    return {
      projectId: fallbackCreated.data.id,
      createdNewProject: true,
      reusedExisting: false,
      resolvedName: candidateName,
    };
  }
}

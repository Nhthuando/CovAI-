import { useState, useEffect, useCallback } from "react";
import {
  Search,
  FolderGit2,
  Lock,
  Loader2,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
} from "lucide-react";
import {
  getGithubRepositoriesApi,
  createProjectApi,
  importGithubRepoApi,
  getProjectsApi,
  deleteProjectApi,
} from "../../../services/project.service";
import { useToast } from "../ToastContext";

function getLangColor(lang) {
  const colors = {
    TypeScript: "#7ba3c9",
    JavaScript: "#b89b6a",
    Python: "#8d93b8",
    Vue: "#6fa38b",
    HTML: "#ba7279",
    CSS: "#8d93b8",
    Go: "#739c99",
    Rust: "#b89b6a",
    Java: "#ba7279",
  };
  return colors[lang] || "#71717a";
}

function RepoItem({ repo, onClose, onSuccess, showToast }) {
  const [importing, setImporting] = useState(false);
  const isSupported = Boolean(
    repo.hasJsOrTs ??
    (!repo.language ||
      repo.language === "JavaScript" ||
      repo.language === "TypeScript" ||
      (Array.isArray(repo.languages) &&
        repo.languages.some(
          (l) =>
            l.toLowerCase() === "javascript" ||
            l.toLowerCase() === "typescript",
        )) ||
      ["HTML", "CSS", "Vue", "Unknown"].includes(repo.language)),
  );

  const handleImport = async () => {
    if (importing) return;

    if (!isSupported) {
      showToast({
        type: "error",
        title: "Unsupported language",
        message: "CovAI requires JavaScript or TypeScript in the repository.",
      });
      return;
    }

    setImporting(true);
    let projectId = null;
    let createdNewProject = false;

    try {
      try {
        const repoUrl = `https://github.com/${repo.owner}/${repo.name}`;
        const projRes = await createProjectApi({
          name: repo.name,
          repoUrl,
        });
        projectId = projRes.data.id;
        createdNewProject = true;
      } catch (createErr) {
        if (
          createErr.message?.includes("already exists") ||
          createErr.message?.includes("Duplicate")
        ) {
          const { projects } = await getProjectsApi();
          const existing = projects?.find((p) => p.name === repo.name);
          if (existing) {
            projectId = existing.id;
          } else {
            throw new Error("Project already exists but could not be found.", {
              cause: createErr,
            });
          }
        } else {
          throw createErr;
        }
      }

      const importRes = await importGithubRepoApi(projectId, repo.owner, repo.name);
      const nowIso = new Date().toISOString();
      const importedProject = {
        id: projectId,
        name: repo.name,
        repoUrl: `https://github.com/${repo.owner}/${repo.name}`,
        defaultBranch: importRes?.defaultBranch || "main",
        branch: importRes?.defaultBranch || "main",
        snapshotId: importRes?.snapshotId || null,
        activeSnapshotId: importRes?.snapshotId || null,
        latestSnapshotId: importRes?.snapshotId || null,
        lifecycleStatus: "NOT_STARTED",
        currentUserRole: "OWNER",
        canManageLifecycle: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      showToast({
        type: "info",
        title: "Processing started",
        message: `"${repo.name}" is being imported. Track progress in Job Queue.`,
      });

      if (onSuccess) onSuccess(importedProject);
      else if (onClose) onClose();
    } catch (err) {
      if (createdNewProject && projectId) {
        deleteProjectApi(projectId).catch(() => {});
      }
      showToast({
        type: "error",
        title: "Import failed",
        message: err.message || "An unexpected error occurred during import.",
      });
      setImporting(false);
    }
  };

  return (
    <div
      className="group flex items-center justify-between px-3 py-2.5 rounded-lg bg-[var(--ps-inset)] hover:bg-[var(--ps-surface-2)] border border-[var(--ps-line)] hover:border-[var(--ps-line-strong)] transition-colors duration-150"
      id={`repo-item-${repo.id}`}
    >
      <div className="flex items-center gap-3 min-w-0 pr-3">
        <div className="w-8 h-8 rounded-md bg-[var(--ps-surface)] border border-[var(--ps-line)] flex items-center justify-center shrink-0">
          {repo.isPrivate ? (
            <Lock size={13} style={{ color: "var(--ps-amber)" }} />
          ) : (
            <FolderGit2
              size={14}
              className="text-[var(--ps-ink-secondary)] group-hover:text-[var(--ps-ink)] transition-colors"
            />
          )}
        </div>

        <div className="flex flex-col min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-[var(--ps-ink)] truncate">
              {repo.name}
            </span>
            {repo.isPrivate && (
              <span className="text-[10px] ps-mono px-1.5 py-0.5 rounded bg-[var(--ps-surface)] border border-[var(--ps-line)] text-[var(--ps-ink-muted)]">
                Private
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 mt-0.5 text-[11px] text-[var(--ps-ink-muted)]">
            {repo.language && (
              <span className="flex items-center gap-1.5">
                <span
                  className="w-2 h-2 rounded-full inline-block"
                  style={{ backgroundColor: repo.langColor }}
                />
                <span>{repo.language}</span>
                {isSupported &&
                  repo.language !== "JavaScript" &&
                  repo.language !== "TypeScript" && (
                    <span
                      className="text-[10px] ps-mono px-1.5 py-0.5 rounded"
                      style={{
                        backgroundColor:
                          "color-mix(in srgb, var(--ps-emerald) 10%, transparent)",
                        color: "var(--ps-emerald)",
                      }}
                    >
                      JS/TS
                    </span>
                  )}
                {!isSupported && (
                  <span
                    className="text-[10px] ps-mono px-1.5 py-0.5 rounded"
                    style={{
                      backgroundColor:
                        "color-mix(in srgb, var(--ps-rose) 10%, transparent)",
                      color: "var(--ps-rose)",
                    }}
                  >
                    Unsupported
                  </span>
                )}
              </span>
            )}
            <span>·</span>
            <span className="ps-mono text-[10.5px]">
              Updated {repo.updatedAt}
            </span>
          </div>
        </div>
      </div>

      <button
        type="button"
        onClick={handleImport}
        disabled={importing || !isSupported}
        title={
          !isSupported
            ? `Only JavaScript/TypeScript supported (Language: ${repo.language})`
            : "Import repository"
        }
        id={`repo-import-${repo.id}`}
        className={`h-7 px-3 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition-colors shrink-0 ${
          !isSupported
            ? "text-[var(--ps-ink-muted)] bg-transparent cursor-not-allowed opacity-50"
            : "border border-[var(--ps-line-strong)] bg-[var(--ps-surface)] hover:bg-[var(--ps-ink)] hover:text-[var(--ps-bg)] hover:border-transparent text-[var(--ps-ink)] cursor-pointer"
        }`}
      >
        {importing && <Loader2 size={12} className="animate-spin" />}
        <span>{!isSupported ? "Unsupported" : "Import"}</span>
      </button>
    </div>
  );
}

export default function RepoList({
  onClose,
  onSuccess,
  hasGithub,
  onReconnectGithub,
}) {
  const [searchQuery, setSearchQuery] = useState("");
  const [repos, setRepos] = useState([]);
  const [loading, setLoading] = useState(hasGithub !== false);
  const [refreshing, setRefreshing] = useState(false);
  const [errorState, setErrorState] = useState(null);
  const [currentPage, setCurrentPage] = useState(1);
  const reposPerPage = 10;
  const { showToast } = useToast();

  const mapRepositories = useCallback((data) => {
    if (!Array.isArray(data)) return [];
    return data
      .map((r) => {
        const hasJsOrTs =
          r.hasJsOrTs ??
          (!r.language ||
            r.language === "JavaScript" ||
            r.language === "TypeScript" ||
            (Array.isArray(r.languages) &&
              r.languages.some(
                (l) =>
                  l.toLowerCase() === "javascript" ||
                  l.toLowerCase() === "typescript",
              )) ||
            ["HTML", "CSS", "Vue", "Unknown"].includes(r.language));

        const rawTimestamp =
          r.pushed_at || r.pushedAt || r.updated_at || r.updatedAt || null;
        const parsedDate = rawTimestamp ? new Date(rawTimestamp) : null;
        const pushedAtMs =
          parsedDate && !Number.isNaN(parsedDate.getTime())
            ? parsedDate.getTime()
            : 0;

        return {
          id: r.id,
          name: r.name,
          language: r.language || "Unknown",
          langColor: getLangColor(r.language),
          pushedAtMs,
          updatedAt:
            pushedAtMs > 0
              ? parsedDate.toLocaleString([], {
                  year: "numeric",
                  month: "numeric",
                  day: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                })
              : "Unknown",
          isPrivate: r.private,
          owner: r.owner?.login,
          languages: r.languages || [],
          hasJsOrTs,
        };
      })
      .sort((a, b) => b.pushedAtMs - a.pushedAtMs);
  }, []);

  const fetchRepositories = useCallback(
    async ({ manual = false } = {}) => {
      if (manual) setRefreshing(true);
      else setLoading(true);
      setErrorState(null);
      try {
        const data = await getGithubRepositoriesApi();
        setRepos(mapRepositories(data));
      } catch (err) {
        setErrorState({
          message: err.message || "Failed to load repositories.",
          code: err.code || null,
        });
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [mapRepositories],
  );

  useEffect(() => {
    if (hasGithub !== true) {
      return;
    }
    let cancelled = false;
    getGithubRepositoriesApi()
      .then((data) => {
        if (cancelled) return;
        setErrorState(null);
        setRepos(mapRepositories(data));
      })
      .catch((err) => {
        if (!cancelled) {
          setErrorState({
            message: err.message || "Failed to load repositories.",
            code: err.code || null,
          });
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [hasGithub, mapRepositories]);

  const isLoading = hasGithub !== false && loading;

  const filteredRepos = repos.filter((r) =>
    r.name.toLowerCase().includes(searchQuery.toLowerCase()),
  );

  const totalPages = Math.ceil(filteredRepos.length / reposPerPage) || 1;
  const displayedRepos = filteredRepos.slice(
    (currentPage - 1) * reposPerPage,
    currentPage * reposPerPage,
  );

  return (
    <div className="flex flex-col h-full gap-3">
      {/* Header & Search */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-6 h-6 rounded-md bg-[var(--ps-surface-2)] border border-[var(--ps-line)] flex items-center justify-center shrink-0">
            <FolderGit2 size={12} className="text-[var(--ps-ink-secondary)]" />
          </div>
          <span className="text-xs font-medium text-[var(--ps-ink)] truncate">
            {isLoading ? "Checking GitHub..." : "GitHub Repositories"}
          </span>
          {!isLoading && (
            <span className="text-[11px] text-[var(--ps-ink-muted)] ps-mono shrink-0">
              {filteredRepos.length} repos
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <div className="relative w-44 sm:w-52">
            <Search
              size={13}
              className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--ps-ink-muted)] pointer-events-none"
            />
            <input
              type="text"
              placeholder="Filter repositories..."
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setCurrentPage(1);
              }}
              className="w-full h-8 pl-8 pr-2.5 text-xs rounded-lg bg-[var(--ps-inset)] border border-[var(--ps-line)] focus:border-[var(--ps-cobalt)] outline-none text-[var(--ps-ink)] placeholder:text-[var(--ps-ink-muted)] transition-colors"
              id="repo-search-input"
            />
          </div>
          <button
            type="button"
            onClick={() => fetchRepositories({ manual: true })}
            disabled={isLoading || refreshing}
            title="Refresh GitHub repositories"
            aria-label="Refresh GitHub repositories"
            id="repo-refresh-btn"
            className="h-8 w-8 rounded-md border border-[var(--ps-line)] bg-[var(--ps-inset)] hover:bg-[var(--ps-surface-2)] text-[var(--ps-ink-secondary)] hover:text-[var(--ps-ink)] flex items-center justify-center transition-colors duration-150 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer shrink-0"
          >
            <RefreshCw size={13} className={refreshing ? "animate-spin" : ""} />
          </button>
        </div>
      </div>

      {/* Repo List */}
      <div className="flex flex-col gap-1.5 overflow-y-auto flex-1 min-h-[245px] max-h-[320px] pr-0.5">
        {isLoading ? (
          <div className="space-y-1.5">
            {[0, 1, 2, 3].map((idx) => (
              <div
                key={idx}
                className="h-[52px] rounded-lg bg-[var(--ps-inset)] border border-[var(--ps-line)] px-3 flex items-center justify-between animate-pulse"
              >
                <div className="flex items-center gap-3">
                  <div className="w-8 h-8 rounded-md bg-[var(--ps-surface-2)]" />
                  <div className="space-y-1.5">
                    <div className="w-32 h-2.5 rounded bg-[var(--ps-surface-2)]" />
                    <div className="w-24 h-2 rounded bg-[var(--ps-surface-2)]" />
                  </div>
                </div>
                <div className="w-14 h-6 rounded-md bg-[var(--ps-surface-2)]" />
              </div>
            ))}
          </div>
        ) : errorState ? (
          <div
            className="flex flex-col items-center justify-center flex-1 py-8 px-4 text-xs text-center rounded-lg border border-dashed border-[var(--ps-line)] gap-2"
            style={{ color: "var(--ps-rose)" }}
          >
            <p className="font-semibold">Unable to load repositories</p>
            <p className="text-[var(--ps-ink-muted)] max-w-xs">
              {errorState.message}
            </p>
            <div className="flex items-center gap-2 mt-1">
              {(errorState.code === "GITHUB_NOT_CONNECTED" ||
                errorState.code === "GITHUB_TOKEN_INVALID") &&
                onReconnectGithub && (
                  <button
                    type="button"
                    onClick={onReconnectGithub}
                    className="h-7 px-3 rounded-md text-xs font-semibold ps-btn-contrast cursor-pointer"
                  >
                    Reconnect GitHub
                  </button>
                )}
              <button
                type="button"
                onClick={() => fetchRepositories({ manual: true })}
                className="h-7 px-3 rounded-md border border-[var(--ps-line)] bg-[var(--ps-surface)] text-[var(--ps-ink)] text-xs font-medium cursor-pointer"
              >
                Retry
              </button>
            </div>
          </div>
        ) : displayedRepos.length > 0 ? (
          displayedRepos.map((repo) => (
            <RepoItem
              key={repo.id}
              repo={repo}
              onClose={onClose}
              onSuccess={onSuccess}
              showToast={showToast}
            />
          ))
        ) : (
          <div className="flex flex-col items-center justify-center flex-1 py-8 gap-2 text-[var(--ps-ink-muted)] rounded-lg border border-dashed border-[var(--ps-line)]">
            <Search size={18} />
            <span className="text-xs">No matching repositories</span>
          </div>
        )}
      </div>

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between pt-2 border-t border-[var(--ps-line)] text-xs text-[var(--ps-ink-secondary)]">
          <span className="text-[11px] ps-mono text-[var(--ps-ink-muted)]">
            Page {currentPage} of {totalPages}
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={currentPage === 1}
              onClick={() => setCurrentPage((curr) => Math.max(curr - 1, 1))}
              className="p-1.5 rounded-md border border-[var(--ps-line)] bg-[var(--ps-surface-2)]/60 hover:bg-[var(--ps-surface-2)] disabled:opacity-30 disabled:cursor-not-allowed transition-colors text-[var(--ps-ink)] cursor-pointer"
              title="Previous page"
              aria-label="Previous page"
            >
              <ChevronLeft size={13} />
            </button>
            <button
              type="button"
              disabled={currentPage === totalPages}
              onClick={() =>
                setCurrentPage((curr) => Math.min(curr + 1, totalPages))
              }
              className="p-1.5 rounded-md border border-[var(--ps-line)] bg-[var(--ps-surface-2)]/60 hover:bg-[var(--ps-surface-2)] disabled:opacity-30 disabled:cursor-not-allowed transition-colors text-[var(--ps-ink)] cursor-pointer"
              title="Next page"
              aria-label="Next page"
            >
              <ChevronRight size={13} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

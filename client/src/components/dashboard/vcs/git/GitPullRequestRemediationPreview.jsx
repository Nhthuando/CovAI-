import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  FilePlus2,
  FileText,
  GitPullRequest,
  Loader2,
  ShieldCheck,
  X,
} from "lucide-react";
import Button from "../../../common/Button";
import ConfirmDialog from "../../../common/ConfirmDialog";
import { gitService } from "../../../../services/git.service";
import { createProjectFileApi } from "../../../../services/project.service";
import { buildPrRemediationGuidance } from "../../../../services/vcsUiHelpers";

const ROW_STYLES = {
  add: "bg-[var(--color-success)]/15 text-[var(--color-success)]",
  del: "bg-[var(--color-danger)]/15 text-[var(--color-danger)]",
  ctx: "text-[var(--color-text-secondary)]",
  hunk: "bg-[var(--color-surface-secondary)] text-[var(--color-text-muted)]",
};
const SIGNS = { add: "+", del: "-", ctx: " ", hunk: "" };

function LineCounts({ additions, deletions }) {
  return (
    <span className="inline-flex items-center gap-1.5 font-mono text-[11px] tabular-nums shrink-0">
      <span className="text-[var(--color-success)]">+{additions}</span>
      <span className="text-[var(--color-danger)]">−{deletions}</span>
    </span>
  );
}

function FrameworkBadge({ framework }) {
  return (
    <span className="px-1.5 py-0.5 rounded text-[10px] font-mono uppercase border border-[var(--color-border)] bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)] shrink-0">
      {framework}
    </span>
  );
}

function DiffView({ rows }) {
  if (!rows?.length) {
    return (
      <div className="p-6 text-center text-xs text-[var(--color-text-muted)]">
        No textual diff is available for this file (binary or too large for GitHub to display).
      </div>
    );
  }
  return (
    <div className="overflow-auto custom-scrollbar font-mono text-xs leading-5" data-testid="remediation-diff">
      <table className="w-full border-collapse">
        <tbody>
          {rows.map((row, index) => (
            <tr key={index} className={ROW_STYLES[row.type]} data-diff-type={row.type}>
              <td className="w-10 select-none px-2 text-right tabular-nums opacity-60">{row.oldLine ?? ""}</td>
              <td className="w-10 select-none px-2 text-right tabular-nums opacity-60">{row.newLine ?? ""}</td>
              <td className="w-4 select-none text-center">{SIGNS[row.type]}</td>
              <td className="whitespace-pre pr-4">{row.text || " "}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function GitPullRequestRemediationPreview({
  projectId,
  pr,
  currentBranch = null,
  isReadOnlyRemote = false,
  canApply = false,
  applyDisabledReason = "",
  onClose,
  onNotice,
  onLog,
}) {
  const [state, setState] = useState({ loading: true, error: "", data: null });
  const [selectedKey, setSelectedKey] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applied, setApplied] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    gitService
      .getPullRequestRemediationPreview(projectId, pr.number, { signal: controller.signal })
      .then((res) => {
        const data = res?.data || null;
        setState({ loading: false, error: "", data });
        const first = data?.proposals?.[0]
          ? `proposal:${data.proposals[0].path}`
          : data?.changedFiles?.[0]
            ? `changed:${data.changedFiles[0].path}`
            : "";
        setSelectedKey(first);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        const message = err?.message || "Failed to build remediation preview";
        setState({ loading: false, error: message, data: null });
        onNotice?.("error", message);
      });
    return () => controller.abort();
  }, [projectId, pr.number, onNotice]);

  const { data } = state;
  const guidance = useMemo(
    () =>
      buildPrRemediationGuidance({
        currentBranch,
        prHeadRef: pr?.headRef,
        prNumber: pr?.number,
        isReadOnlyRemote,
        applied,
      }),
    [currentBranch, pr?.headRef, pr?.number, isReadOnlyRemote, applied],
  );
  const selected = useMemo(() => {
    if (!data) return null;
    if (selectedKey.startsWith("proposal:")) {
      const file = data.proposals.find((p) => `proposal:${p.path}` === selectedKey);
      return file ? { kind: "proposal", file } : null;
    }
    const file = data.changedFiles.find((f) => `changed:${f.path}` === selectedKey);
    return file ? { kind: "changed", file } : null;
  }, [data, selectedKey]);

  const handleApply = useCallback(async () => {
    if (!data?.proposals?.length) return;
    setApplying(true);
    const failures = [];
    let written = 0;
    for (const proposal of data.proposals) {
      try {
        await createProjectFileApi(projectId, proposal.path, proposal.proposed);
        written += 1;
        window.dispatchEvent(
          new CustomEvent("covai:workspace-saved", { detail: { projectId, path: proposal.path } }),
        );
      } catch (err) {
        console.error("[remediation] Failed to write", proposal.path, err);
        failures.push(`${proposal.path}: ${err?.message || "write failed"}`);
      }
    }
    setApplying(false);
    setConfirmOpen(false);
    if (written) {
      setApplied(true);
      onLog?.(`remediation apply #${pr.number}: wrote ${written} test file(s) to the workspace (not pushed)`);
      onNotice?.(
        failures.length ? "error" : "success",
        failures.length
          ? `Applied ${written} file(s) to the workspace; ${failures.length} failed: ${failures[0]}`
          : guidance.appliedNotice,
      );
    } else {
      onNotice?.("error", `Could not apply proposal: ${failures[0] || "unknown error"}`);
    }
  }, [data, projectId, pr.number, onLog, onNotice, guidance.appliedNotice]);

  const proposals = data?.proposals || [];
  const changedFiles = data?.changedFiles || [];

  return (
    <div className="fixed inset-0 z-[80] flex justify-end bg-black/60" role="dialog" aria-modal="true" aria-label="Pull Request Remediation Preview">
      <div className="flex h-full w-full max-w-[1100px] flex-col border-l border-[var(--color-border)] bg-[var(--color-bg)] text-[var(--color-text)]">
        <div className="flex items-start justify-between gap-3 border-b border-[var(--color-border)] bg-[var(--color-surface)] px-5 py-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <GitPullRequest size={15} className="text-[var(--color-primary)]" />
              <span>Pull Request Remediation Preview</span>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-[var(--color-text-secondary)]">
              <span className="font-mono font-semibold tabular-nums text-[var(--color-primary)]">#{pr.number}</span>
              <span className="truncate font-semibold text-[var(--color-text)]">{pr.title}</span>
              <span className="font-mono text-[11px] text-[var(--color-text-muted)]">
                {pr.headRef} → {pr.baseRef}
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close preview"
            className="cursor-pointer rounded-md p-1 text-[var(--color-text-muted)] transition-colors duration-150 hover:bg-[var(--color-surface-secondary)] hover:text-[var(--color-text)]"
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex items-center gap-2 border-b border-[var(--color-border)] bg-[var(--color-surface-secondary)] px-5 py-2 text-xs text-[var(--color-text-secondary)]">
          <ShieldCheck size={13} className="shrink-0 text-[var(--color-success)]" />
          <span>{guidance.statusMessage}</span>
        </div>

        {guidance.branchMismatch && (
          <div className="flex items-center gap-2 border-b border-amber-500/20 bg-amber-500/10 px-5 py-2 text-xs text-amber-400">
            <AlertTriangle size={13} className="shrink-0" />
            <span>{guidance.mismatchMessage}</span>
          </div>
        )}

        {state.loading ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 text-xs text-[var(--color-text-muted)]">
            <Loader2 size={20} className="animate-spin" />
            <span>Reading pull request files and generating proposed tests. This can take up to a minute.</span>
          </div>
        ) : state.error ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs">
            <AlertTriangle size={20} className="text-[var(--color-danger)]" />
            <span className="text-[var(--color-text)]">{state.error}</span>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col md:flex-row">
            <div className="flex max-h-60 w-full shrink-0 flex-col overflow-y-auto border-b border-[var(--color-border)] bg-[var(--color-surface)] custom-scrollbar md:max-h-none md:w-80 md:border-b-0 md:border-r">
              <div className="px-4 pt-3 pb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">
                Proposed test additions ({proposals.length})
              </div>
              {proposals.length === 0 && (
                <p className="px-4 pb-2 text-xs text-[var(--color-text-muted)]">No test additions were proposed.</p>
              )}
              {proposals.map((p) => (
                <button
                  key={p.path}
                  type="button"
                  onClick={() => setSelectedKey(`proposal:${p.path}`)}
                  className={`flex w-full cursor-pointer flex-col gap-1 px-4 py-2 text-left transition-colors duration-150 hover:bg-[var(--color-surface-secondary)] ${
                    selectedKey === `proposal:${p.path}` ? "bg-[var(--color-surface-secondary)]" : ""
                  }`}
                >
                  <span className="flex items-center gap-1.5 text-xs">
                    <FilePlus2 size={12} className="shrink-0 text-[var(--color-success)]" />
                    <span className="truncate font-mono">{p.path}</span>
                  </span>
                  <span className="flex items-center gap-2">
                    <LineCounts additions={p.additions} deletions={p.deletions} />
                    <FrameworkBadge framework={p.framework} />
                    <span className="text-[10px] text-[var(--color-text-muted)]">{p.isNew ? "new file" : "update"}</span>
                  </span>
                </button>
              ))}

              <div className="px-4 pt-4 pb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">
                Changed files in this pull request ({changedFiles.length})
              </div>
              {changedFiles.map((f) => (
                <button
                  key={f.path}
                  type="button"
                  onClick={() => setSelectedKey(`changed:${f.path}`)}
                  className={`flex w-full cursor-pointer flex-col gap-1 px-4 py-2 text-left transition-colors duration-150 hover:bg-[var(--color-surface-secondary)] ${
                    selectedKey === `changed:${f.path}` ? "bg-[var(--color-surface-secondary)]" : ""
                  }`}
                >
                  <span className="flex items-center gap-1.5 text-xs">
                    <FileText size={12} className="shrink-0 text-[var(--color-text-muted)]" />
                    <span className="truncate font-mono">{f.path}</span>
                  </span>
                  <span className="flex items-center gap-2">
                    <LineCounts additions={f.additions} deletions={f.deletions} />
                    <span className="text-[10px] text-[var(--color-text-muted)]">{f.status}</span>
                  </span>
                </button>
              ))}
            </div>

            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              {data?.warnings?.length > 0 && (
                <div className="space-y-1 border-b border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-2 text-[11px] text-[var(--color-text-secondary)]">
                  {data.warnings.map((w) => (
                    <p key={w} className="flex items-start gap-1.5">
                      <AlertTriangle size={11} className="mt-0.5 shrink-0 text-[var(--color-warning)]" />
                      <span>{w}</span>
                    </p>
                  ))}
                </div>
              )}
              {selected ? (
                <>
                  <div className="flex flex-wrap items-center gap-2 border-b border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-2 text-xs">
                    <span className="truncate font-mono font-semibold">{selected.file.path}</span>
                    <LineCounts additions={selected.file.additions} deletions={selected.file.deletions} />
                    {selected.kind === "proposal" && <FrameworkBadge framework={selected.file.framework} />}
                    <span className="text-[11px] text-[var(--color-text-muted)]">
                      {selected.kind === "proposal"
                        ? `Original vs proposed (tests for ${selected.file.sourcePath})`
                        : "Pull request patch"}
                    </span>
                  </div>
                  <div className="min-h-0 flex-1 overflow-auto bg-[var(--color-bg)]">
                    <DiffView rows={selected.file.diff} />
                  </div>
                </>
              ) : (
                <div className="flex flex-1 items-center justify-center text-xs text-[var(--color-text-muted)]">
                  Select a file to compare original and proposed code.
                </div>
              )}
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--color-border)] bg-[var(--color-surface)] px-5 py-3">
          <span className="text-[11px] text-[var(--color-text-muted)]">
            {`Up to ${data?.maxFiles ?? 3} source files are analysed per preview. ${guidance.footerMessage}`}
          </span>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="secondary" onClick={onClose} disabled={applying}>
              Discard
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={!canApply || !proposals.length || applied || state.loading}
              title={!canApply ? applyDisabledReason : "Write the proposed test files to the project workspace"}
              onClick={() => setConfirmOpen(true)}
            >
              Apply to workspace
            </Button>
          </div>
        </div>
      </div>

      <ConfirmDialog
        isOpen={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        onConfirm={handleApply}
        loading={applying}
        variant="warning"
        title="Apply proposed tests to the workspace?"
        message={`This writes ${proposals.length} new test file(s) into your project workspace. Nothing is committed or pushed to GitHub.`}
        confirmText="Apply to workspace"
      >
        {guidance.branchMismatch && (
          <div className="mb-2 rounded-md border border-amber-500/20 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-400">
            {guidance.mismatchMessage}
          </div>
        )}
        <ul className="mt-2 space-y-0.5 font-mono text-[11px] text-[var(--color-text-secondary)]">
          {proposals.map((p) => (
            <li key={p.path}>{p.path}</li>
          ))}
        </ul>
      </ConfirmDialog>
    </div>
  );
}

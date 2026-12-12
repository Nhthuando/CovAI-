import { useMemo, useState } from "react";
import {
  AlertOctagon,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileCode2,
  Info,
  Layers,
  List,
  Search,
  ShieldCheck,
  Sparkles,
  Wrench,
} from "lucide-react";
import {
  SEVERITIES,
  SEVERITY_META,
  extractCategories,
  filterFindings,
  groupFindingsByFile,
} from "./securityScanUtils.js";

function SeverityBadge({ severity }) {
  const meta = SEVERITY_META[severity] || SEVERITY_META.LOW;
  const Icon =
    severity === "CRITICAL"
      ? AlertOctagon
      : severity === "HIGH"
        ? AlertTriangle
        : severity === "MEDIUM"
          ? Info
          : CheckCircle2;

  return (
    <span
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-mono font-semibold ${meta.badgeClass}`}
    >
      <Icon className="h-3 w-3 shrink-0" />
      {severity}
    </span>
  );
}

function FindingRow({ finding, onOpenFile }) {
  const [showRemediation, setShowRemediation] = useState(false);

  return (
    <div className="p-4 hover:bg-[var(--color-surface-secondary)]/55 transition-colors duration-150 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <SeverityBadge severity={finding.severity} />
          <span className="font-mono text-xs font-semibold text-[var(--color-text)]">
            {finding.type}
          </span>
          {finding.title && finding.title !== finding.type && (
            <span className="text-xs text-[var(--color-text-secondary)] truncate">
              {finding.title}
            </span>
          )}
          {finding.cwe && (
            <span className="px-1.5 py-0.5 rounded border border-[var(--color-border)] bg-[var(--color-surface-secondary)] text-[10px] font-mono text-[var(--color-text-secondary)]">
              {finding.cwe}
            </span>
          )}
          {finding.source === "AI" && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-[var(--color-primary)]/35 bg-[var(--color-primary)]/10 text-[10px] font-mono font-medium text-[var(--color-primary)]">
              <Sparkles className="h-2.5 w-2.5" />
              AI
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={() => onOpenFile?.(finding.file, finding.line || null)}
          disabled={!onOpenFile || !finding.file}
          className="inline-flex items-center gap-1.5 font-mono text-xs text-[var(--color-primary)] hover:text-[var(--color-primary-hover)] hover:underline disabled:no-underline disabled:text-[var(--color-text-secondary)] transition-colors duration-150 cursor-pointer disabled:cursor-default"
          title={onOpenFile ? "Open file in editor" : finding.file}
        >
          <span>
            {finding.file}
            {finding.line ? `:${finding.line}` : ""}
          </span>
          {onOpenFile && finding.file && <ExternalLink className="h-3 w-3 shrink-0" />}
        </button>
      </div>

      <p className="text-xs leading-relaxed text-[var(--color-text-secondary)]">
        {finding.description}
      </p>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-[var(--color-text-muted)]">
          {finding.category && <span>Category: {finding.category}</span>}
          {finding.owasp && <span>· {finding.owasp}</span>}
        </div>

        {finding.remediation && (
          <button
            type="button"
            onClick={() => setShowRemediation((prev) => !prev)}
            className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--color-primary)] hover:text-[var(--color-primary-hover)] transition-colors duration-150 cursor-pointer"
          >
            <Wrench className="h-3 w-3" />
            <span>{showRemediation ? "Hide remediation" : "Remediation guidance"}</span>
          </button>
        )}
      </div>

      {showRemediation && finding.remediation && (
        <div className="mt-2 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] px-3 py-2 text-xs text-[var(--color-text)] leading-relaxed">
          <span className="font-semibold text-[var(--color-text)]">Recommended fix: </span>
          <span className="text-[var(--color-text-secondary)]">{finding.remediation}</span>
        </div>
      )}
    </div>
  );
}

export default function SecurityFindingsPanel({
  findings = [],
  summary,
  hasSnapshot = true,
  latestJob = null,
  onOpenFile = null,
}) {
  const [severityFilter, setSeverityFilter] = useState("ALL");
  const [categoryFilter, setCategoryFilter] = useState("ALL");
  const [sourceFilter, setSourceFilter] = useState("ALL");
  const [searchQuery, setSearchQuery] = useState("");
  const [viewMode, setViewMode] = useState("list");
  const [collapsedFiles, setCollapsedFiles] = useState({});

  const categories = useMemo(() => extractCategories(findings), [findings]);
  const hasAiFindings = useMemo(
    () => findings.some((f) => f?.source === "AI"),
    [findings],
  );

  const filteredFindings = useMemo(
    () =>
      filterFindings(findings, {
        severity: severityFilter,
        category: categoryFilter,
        source: sourceFilter,
        query: searchQuery,
      }),
    [findings, severityFilter, categoryFilter, sourceFilter, searchQuery],
  );

  const groupedFiles = useMemo(
    () => (viewMode === "grouped" ? groupFindingsByFile(filteredFindings) : []),
    [viewMode, filteredFindings],
  );

  const bySeverity = summary?.bySeverity || {
    CRITICAL: 0,
    HIGH: 0,
    MEDIUM: 0,
    LOW: 0,
  };

  const resetFilters = () => {
    setSeverityFilter("ALL");
    setCategoryFilter("ALL");
    setSourceFilter("ALL");
    setSearchQuery("");
  };

  const toggleFileGroup = (file) => {
    setCollapsedFiles((prev) => ({ ...prev, [file]: !prev[file] }));
  };

  return (
    <div className="space-y-3">
      {/* Filter Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {SEVERITIES.map((sev) => {
            const count =
              sev === "ALL" ? (summary?.total ?? findings.length) : (bySeverity[sev] ?? 0);
            const active = severityFilter === sev;
            return (
              <button
                key={sev}
                type="button"
                onClick={() => setSeverityFilter(sev)}
                className={`px-2.5 py-1 rounded-md border text-xs font-mono tabular-nums transition-colors duration-150 cursor-pointer ${
                  active
                    ? "border-[var(--color-primary)] bg-[var(--color-primary)]/12 text-[var(--color-primary)] font-semibold"
                    : "border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-secondary)] hover:text-[var(--color-text)]"
                }`}
              >
                {sev} ({count})
              </button>
            );
          })}

          {categories.length > 1 && (
            <select
              aria-label="Filter by category"
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="px-2.5 py-1 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] text-xs text-[var(--color-text)] focus:outline-none focus:border-[var(--color-focus)]"
            >
              <option value="ALL">All categories</option>
              {categories.map((cat) => (
                <option key={cat.name} value={cat.name}>
                  {cat.name} ({cat.count})
                </option>
              ))}
            </select>
          )}

          {hasAiFindings && (
            <select
              aria-label="Filter by detection source"
              value={sourceFilter}
              onChange={(e) => setSourceFilter(e.target.value)}
              className="px-2.5 py-1 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] text-xs text-[var(--color-text)] focus:outline-none focus:border-[var(--color-focus)]"
            >
              <option value="ALL">All sources</option>
              <option value="STATIC">Static rules</option>
              <option value="AI">AI review</option>
            </select>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] p-0.5">
            <button
              type="button"
              onClick={() => setViewMode("list")}
              className={`inline-flex items-center gap-1 px-2 py-1 rounded text-xs transition-colors duration-150 cursor-pointer ${
                viewMode === "list"
                  ? "bg-[var(--color-surface-secondary)] text-[var(--color-text)] font-medium"
                  : "text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
              }`}
            >
              <List className="h-3.5 w-3.5" />
              List
            </button>
            <button
              type="button"
              onClick={() => setViewMode("grouped")}
              className={`inline-flex items-center gap-1 px-2 py-1 rounded text-xs transition-colors duration-150 cursor-pointer ${
                viewMode === "grouped"
                  ? "bg-[var(--color-surface-secondary)] text-[var(--color-text)] font-medium"
                  : "text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
              }`}
            >
              <Layers className="h-3.5 w-3.5" />
              By File
            </button>
          </div>

          <div className="relative w-full sm:w-64">
            <Search className="h-3.5 w-3.5 text-[var(--color-text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter by file, CWE, rule..."
              className="w-full pl-8 pr-3 py-1.5 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] text-xs text-[var(--color-text)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-focus)]"
            />
          </div>
        </div>
      </div>

      {/* Findings Surface */}
      {!hasSnapshot ? (
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-10 text-center space-y-2">
          <ShieldCheck className="h-8 w-8 mx-auto text-[var(--color-text-muted)]" />
          <div className="text-sm font-medium text-[var(--color-text)]">
            No project snapshot available yet
          </div>
          <div className="text-xs text-[var(--color-text-secondary)]">
            Import a repository or upload a project snapshot before running a security scan.
          </div>
        </div>
      ) : filteredFindings.length === 0 ? (
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-10 text-center space-y-2">
          <ShieldCheck className="h-8 w-8 mx-auto text-[var(--color-success)]" />
          <div className="text-sm font-medium text-[var(--color-text)]">
            {findings.length === 0
              ? latestJob
                ? "No security vulnerabilities detected"
                : "No security scan executed yet"
              : "No findings match the active filter"}
          </div>
          <div className="text-xs text-[var(--color-text-secondary)]">
            {findings.length === 0 && !latestJob
              ? 'Click "Run Security Scan" to inspect this snapshot for hardcoded secrets, injection sinks, and unsafe dependencies.'
              : findings.length === 0
                ? "All security rules passed on the scanned snapshot files."
                : "Try clearing the search query or resetting severity and category filters."}
          </div>
          {findings.length > 0 && (
            <div className="pt-2">
              <button
                type="button"
                onClick={resetFilters}
                className="px-3 py-1.5 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] hover:bg-[var(--color-surface-muted)] text-xs font-medium text-[var(--color-text)] transition-colors duration-150 cursor-pointer"
              >
                Reset filters
              </button>
            </div>
          )}
        </div>
      ) : viewMode === "grouped" ? (
        <div className="space-y-3">
          {groupedFiles.map((group) => {
            const isCollapsed = Boolean(collapsedFiles[group.file]);
            return (
              <div
                key={group.file}
                className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] overflow-hidden"
              >
                <button
                  type="button"
                  onClick={() => toggleFileGroup(group.file)}
                  className="w-full px-4 py-2.5 bg-[var(--color-surface-secondary)] border-b border-[var(--color-border)] flex items-center justify-between gap-2 text-left cursor-pointer hover:bg-[var(--color-surface-muted)]/60 transition-colors duration-150"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {isCollapsed ? (
                      <ChevronRight className="h-4 w-4 text-[var(--color-text-muted)] shrink-0" />
                    ) : (
                      <ChevronDown className="h-4 w-4 text-[var(--color-text-muted)] shrink-0" />
                    )}
                    <FileCode2 className="h-4 w-4 text-[var(--color-primary)] shrink-0" />
                    <span className="font-mono text-xs font-semibold text-[var(--color-text)] truncate">
                      {group.file}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 font-mono text-[11px] tabular-nums shrink-0">
                    <SeverityBadge severity={group.maxSeverity} />
                    <span className="px-2 py-0.5 rounded border border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-text-secondary)]">
                      {group.findings.length} issue(s)
                    </span>
                  </div>
                </button>
                {!isCollapsed && (
                  <div className="divide-y divide-[var(--color-border)]">
                    {group.findings.map((finding, idx) => (
                      <FindingRow
                        key={finding.id || `${finding.type}-${finding.line}-${idx}`}
                        finding={finding}
                        onOpenFile={onOpenFile}
                      />
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] divide-y divide-[var(--color-border)] overflow-hidden">
          {filteredFindings.map((finding, idx) => (
            <FindingRow
              key={finding.id || `${finding.type}-${finding.line}-${idx}`}
              finding={finding}
              onOpenFile={onOpenFile}
            />
          ))}
        </div>
      )}
    </div>
  );
}

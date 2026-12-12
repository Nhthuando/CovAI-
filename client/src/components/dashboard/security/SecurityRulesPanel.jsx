import { useMemo, useState } from "react";
import { BookOpen, Loader2, Search, Wrench } from "lucide-react";
import { SEVERITIES, SEVERITY_META, filterRules } from "./securityScanUtils.js";

export default function SecurityRulesPanel({ rules = [], loading = false }) {
  const [severityFilter, setSeverityFilter] = useState("ALL");
  const [searchQuery, setSearchQuery] = useState("");

  const filtered = useMemo(
    () => filterRules(rules, { severity: severityFilter, query: searchQuery }),
    [rules, severityFilter, searchQuery],
  );

  if (loading && rules.length === 0) {
    return (
      <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-8 flex items-center justify-center gap-2 text-xs text-[var(--color-text-secondary)]">
        <Loader2 className="h-4 w-4 animate-spin" />
        Loading security rules catalog...
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {SEVERITIES.map((sev) => {
            const count =
              sev === "ALL"
                ? rules.length
                : rules.filter((r) => String(r?.severity).toUpperCase() === sev).length;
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
        </div>

        <div className="relative w-full sm:w-64">
          <Search className="h-3.5 w-3.5 text-[var(--color-text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search rule ID, CWE, OWASP..."
            className="w-full pl-8 pr-3 py-1.5 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] text-xs text-[var(--color-text)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-focus)]"
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-10 text-center space-y-2">
          <BookOpen className="h-7 w-7 mx-auto text-[var(--color-text-muted)]" />
          <div className="text-sm font-medium text-[var(--color-text)]">
            No matching rules
          </div>
          <div className="text-xs text-[var(--color-text-secondary)]">
            Adjust the severity filter or search keyword to view rules.
          </div>
        </div>
      ) : (
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] divide-y divide-[var(--color-border)] overflow-hidden">
          {filtered.map((rule) => {
            const sevMeta = SEVERITY_META[rule.severity] || SEVERITY_META.LOW;
            return (
              <div
                key={rule.id || rule.type}
                className="p-4 hover:bg-[var(--color-surface-secondary)]/50 transition-colors duration-150 space-y-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <span
                      className={`inline-flex items-center px-2 py-0.5 rounded-md border text-[11px] font-mono font-semibold ${sevMeta.badgeClass}`}
                    >
                      {rule.severity}
                    </span>
                    <span className="px-1.5 py-0.5 rounded border border-[var(--color-border)] bg-[var(--color-surface-secondary)] font-mono text-[11px] text-[var(--color-text)]">
                      {rule.id}
                    </span>
                    <span className="font-mono text-xs font-semibold text-[var(--color-text)]">
                      {rule.type}
                    </span>
                    <span className="text-xs text-[var(--color-text-secondary)]">
                      {rule.title}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono text-[var(--color-text-muted)]">
                    {rule.cwe && (
                      <span className="px-1.5 py-0.5 rounded border border-[var(--color-border)] bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)]">
                        {rule.cwe}
                      </span>
                    )}
                    {rule.category && <span>{rule.category}</span>}
                  </div>
                </div>

                <p className="text-xs text-[var(--color-text-secondary)] leading-relaxed">
                  {rule.description}
                </p>

                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--color-text-muted)]">
                  {rule.owasp && <span className="font-mono">{rule.owasp}</span>}
                  {rule.remediation && (
                    <span className="inline-flex items-start gap-1.5 text-[var(--color-text-secondary)]">
                      <Wrench className="h-3 w-3 mt-0.5 text-[var(--color-primary)] shrink-0" />
                      <span>{rule.remediation}</span>
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

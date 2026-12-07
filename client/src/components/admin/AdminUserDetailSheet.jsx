import { useEffect, useState } from "react";
import {
  Activity,
  Ban,
  Coins,
  FolderGit2,
  GitBranch,
  History,
  LockOpen,
  Mail,
  RotateCcw,
  ShieldCheck,
  UserCheck,
} from "lucide-react";
import { getAdminUserDetailApi } from "../../services/admin.service";
import { Skeleton } from "../common/Skeleton";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "../ui/sheet";
import {
  canUnlockUser,
  formatJobDuration,
  formatNumber,
  formatTimestamp,
  getSystemRoleBadgeVariant,
  getUserAccountStatus,
} from "./adminWorkspace.utils";

function formatAuditAction(action) {
  return String(action || "")
    .toLowerCase()
    .split("_")
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : ""))
    .join(" ");
}

function getJobBadgeVariant(status) {
  const s = String(status || "").toUpperCase();
  if (s === "SUCCESS" || s === "COMPLETED") return "success";
  if (s === "FAILED" || s === "ERROR" || s === "CANCELED") return "danger";
  if (s === "RUNNING") return "info";
  if (s === "QUEUED" || s === "PENDING") return "warning";
  return "secondary";
}

export default function AdminUserDetailSheet({
  userId,
  currentUserId,
  refreshKey = 0,
  onClose,
  onRequestSuspend,
  onRequestUnlock,
  onRequestGrantTokens,
  onRequestResetAiUsage,
}) {
  const [fetchState, setFetchState] = useState({
    key: null,
    detail: null,
    error: null,
  });

  const requestKey = userId ? `${userId}:${refreshKey}` : null;

  useEffect(() => {
    if (!userId || !requestKey) return;
    let alive = true;
    (async () => {
      try {
        const res = await getAdminUserDetailApi(userId);
        if (!alive) return;
        setFetchState({ key: requestKey, detail: res, error: null });
      } catch (err) {
        console.error("[AdminUserDetailSheet] Failed to load user detail:", err);
        if (!alive) return;
        setFetchState({
          key: requestKey,
          detail: null,
          error: err.message || "Failed to load user details.",
        });
      }
    })();
    return () => {
      alive = false;
    };
  }, [userId, requestKey]);

  const isSameUser = Boolean(
    userId && fetchState.detail?.user?.id === userId,
  );
  const detail = isSameUser ? fetchState.detail : null;
  const error = fetchState.key === requestKey ? fetchState.error : null;
  const loading = Boolean(userId && fetchState.key !== requestKey);

  const user = detail?.user || null;
  const statusMeta = user ? getUserAccountStatus(user) : null;
  const isSelf = Boolean(user && user.id === currentUserId);
  const tokenPct =
    user && user.aiTokenQuotaLimit > 0
      ? Math.min(100, Math.round((user.aiTokenUsage / user.aiTokenQuotaLimit) * 100))
      : 0;

  return (
    <Sheet open={Boolean(userId)} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" data-testid="admin-user-detail-sheet">
        <SheetHeader>
          <SheetTitle>Account Inspector</SheetTitle>
          <SheetDescription>
            Full profile metadata, AI quota balance, workspace activity, and audit history.
          </SheetDescription>
        </SheetHeader>

        <SheetBody>
          {loading && !user ? (
            <div className="space-y-4">
              <Skeleton className="h-16 w-full" />
              <div className="grid grid-cols-2 gap-3">
                <Skeleton className="h-20 w-full" />
                <Skeleton className="h-20 w-full" />
                <Skeleton className="h-20 w-full" />
                <Skeleton className="h-20 w-full" />
              </div>
              <Skeleton className="h-32 w-full" />
            </div>
          ) : error ? (
            <div
              role="alert"
              className="rounded-md border border-rose-500/20 bg-rose-500/10 p-4 text-sm text-rose-500"
            >
              {error}
            </div>
          ) : user ? (
            <>
              <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-secondary)] p-4 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-10 h-10 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] flex items-center justify-center font-mono text-sm font-semibold text-[var(--color-primary)] shrink-0">
                      {(user.name || user.email || "?").slice(0, 2).toUpperCase()}
                    </div>
                    <div className="min-w-0">
                      <div className="font-semibold text-[var(--color-text)] truncate">
                        {user.name || "Unnamed User"}
                      </div>
                      <div className="text-xs font-mono text-[var(--color-text-muted)] truncate">
                        {user.email}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <Badge variant={getSystemRoleBadgeVariant(user.systemRole)} className="font-mono">
                      {user.systemRole}
                    </Badge>
                    {statusMeta && (
                      <Badge variant={statusMeta.badgeVariant}>{statusMeta.label}</Badge>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--color-text-muted)] pt-2 border-t border-[var(--color-border)]">
                  <span className="inline-flex items-center gap-1.5">
                    {user.authProvider === "GITHUB" ? (
                      <GitBranch className="w-3.5 h-3.5" />
                    ) : (
                      <Mail className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {user.githubLogin ? `GitHub (@${user.githubLogin})` : user.authProvider || "EMAIL"}
                    </span>
                  </span>
                  <span className="font-mono tabular-nums">
                    Joined: {formatTimestamp(user.createdAt)}
                  </span>
                  {Number(user.failedLoginAttempts) > 0 && (
                    <span className="font-mono tabular-nums text-amber-500">
                      Failed logins: {formatNumber(user.failedLoginAttempts)}
                    </span>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] p-3">
                  <div className="text-[11px] text-[var(--color-text-muted)]">Projects</div>
                  <div className="text-lg font-semibold font-mono tabular-nums text-[var(--color-text)] mt-0.5">
                    {formatNumber(user.projectCount)}
                    <span className="text-xs font-normal text-[var(--color-text-muted)] ml-1">
                      owned · {formatNumber(user.memberProjectCount)} shared
                    </span>
                  </div>
                </div>

                <div className="rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] p-3">
                  <div className="text-[11px] text-[var(--color-text-muted)]">Pipeline Jobs</div>
                  <div className="text-lg font-semibold font-mono tabular-nums text-[var(--color-text)] mt-0.5">
                    {formatNumber(user.jobCount)}
                  </div>
                </div>

                <div className="rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] p-3">
                  <div className="text-[11px] text-[var(--color-text-muted)]">Daily AI Requests</div>
                  <div className="text-lg font-semibold font-mono tabular-nums text-[var(--color-text)] mt-0.5">
                    {formatNumber(user.effectiveUsedToday)} / {formatNumber(user.effectiveDailyLimit)}
                  </div>
                </div>

                <div className="rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] p-3">
                  <div className="text-[11px] text-[var(--color-text-muted)]">AI Token Balance</div>
                  <div className="text-sm font-semibold font-mono tabular-nums text-[var(--color-text)] mt-1">
                    {formatNumber(user.remainingTokens)} left
                  </div>
                  <div className="mt-1.5 h-1.5 w-full rounded-full bg-[var(--color-surface-muted)] overflow-hidden">
                    <div
                      className="h-full bg-[var(--color-primary)]"
                      style={{ width: `${tokenPct}%` }}
                    />
                  </div>
                  <div className="text-[10px] font-mono tabular-nums text-[var(--color-text-muted)] mt-1">
                    {formatNumber(user.aiTokenUsage)} / {formatNumber(user.aiTokenQuotaLimit)} used
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="default"
                  onClick={() => onRequestGrantTokens?.(user)}
                  data-testid="admin-detail-grant-tokens"
                >
                  <Coins className="w-3.5 h-3.5" />
                  <span>Grant Tokens</span>
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => onRequestResetAiUsage?.(user)}
                  data-testid="admin-detail-reset-ai"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Reset Daily AI</span>
                </Button>
                {canUnlockUser(user) && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => onRequestUnlock?.(user)}
                  >
                    <LockOpen className="w-3.5 h-3.5" />
                    <span>Unlock</span>
                  </Button>
                )}
                <Button
                  size="sm"
                  variant={user.isSuspended ? "secondary" : "destructive"}
                  disabled={isSelf}
                  onClick={() => onRequestSuspend?.(user)}
                >
                  {user.isSuspended ? (
                    <UserCheck className="w-3.5 h-3.5" />
                  ) : (
                    <Ban className="w-3.5 h-3.5" />
                  )}
                  <span>{user.isSuspended ? "Unsuspend" : "Suspend"}</span>
                </Button>
              </div>

              <div className="space-y-2.5">
                <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">
                  <FolderGit2 className="w-3.5 h-3.5" />
                  <span>Recent Projects ({detail.recentProjects?.length || 0})</span>
                </div>
                {detail.recentProjects?.length > 0 ? (
                  <div className="space-y-1.5">
                    {detail.recentProjects.map((proj) => (
                      <div
                        key={proj.id}
                        className="flex items-center justify-between gap-2 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] px-3 py-2 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="font-medium text-[var(--color-text)] truncate">
                            {proj.name}
                          </div>
                          <div className="font-mono tabular-nums text-[11px] text-[var(--color-text-muted)]">
                            {formatNumber(proj.snapshotCount)} snapshots · {formatNumber(proj.jobCount)} jobs
                          </div>
                        </div>
                        <Badge variant="outline" className="font-mono text-[10px] shrink-0">
                          {proj.lifecycleStatus || proj.status}
                        </Badge>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-[var(--color-text-muted)]">No projects owned by this account.</p>
                )}
              </div>

              <div className="space-y-2.5">
                <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">
                  <Activity className="w-3.5 h-3.5" />
                  <span>Recent Jobs ({detail.recentJobs?.length || 0})</span>
                </div>
                {detail.recentJobs?.length > 0 ? (
                  <div className="space-y-1.5">
                    {detail.recentJobs.map((job) => (
                      <div
                        key={job.id}
                        className="flex items-center justify-between gap-2 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] px-3 py-2 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="font-mono text-[var(--color-text)] truncate">
                            {job.type}
                          </div>
                          <div className="text-[11px] text-[var(--color-text-muted)] truncate">
                            {job.project?.name || "Unknown"} · {formatJobDuration(job)}
                          </div>
                        </div>
                        <Badge variant={getJobBadgeVariant(job.status)} className="shrink-0">
                          {job.status}
                        </Badge>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-[var(--color-text-muted)]">No jobs executed by this account.</p>
                )}
              </div>

              <div className="space-y-2.5">
                <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">
                  <History className="w-3.5 h-3.5" />
                  <span>Admin Audit Trail ({detail.recentAuditLogs?.length || 0})</span>
                </div>
                {detail.recentAuditLogs?.length > 0 ? (
                  <div className="space-y-1.5">
                    {detail.recentAuditLogs.map((entry) => (
                      <div
                        key={entry.id}
                        className="rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] px-3 py-2 text-xs space-y-1"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 font-medium text-[var(--color-text)]">
                            <ShieldCheck className="w-3.5 h-3.5 text-[var(--color-primary)]" />
                            {formatAuditAction(entry.action)}
                          </span>
                          <span className="font-mono tabular-nums text-[11px] text-[var(--color-text-muted)]">
                            {formatTimestamp(entry.createdAt)}
                          </span>
                        </div>
                        <div className="text-[11px] font-mono text-[var(--color-text-muted)]">
                          By: {entry.actor?.email || "System"}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-[var(--color-text-muted)]">
                    No administrative actions recorded for this account.
                  </p>
                )}
              </div>
            </>
          ) : null}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

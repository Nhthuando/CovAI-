import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Ban,
  ChevronLeft,
  ChevronRight,
  Eye,
  GitBranch,
  Info,
  Lock,
  LockOpen,
  Mail,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  UserCheck,
} from "lucide-react";
import { useAuth } from "../../hooks/useAuth";
import {
  getAdminUsersApi,
  resetUserAiUsageApi,
  suspendUserApi,
  unlockUserApi,
  updateUserRoleApi,
} from "../../services/admin.service";
import ConfirmDialog from "../common/ConfirmDialog";
import { Skeleton } from "../common/Skeleton";
import { useToast } from "../dashboard/ToastContext";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Card, CardContent } from "../ui/card";
import { Input, NativeSelect } from "../ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../ui/table";
import AdminUserDetailSheet from "./AdminUserDetailSheet";
import GrantAiTokensModal from "./GrantAiTokensModal";
import {
  DEFAULT_ADMIN_PAGE_SIZE,
  canEditUserRole,
  canUnlockUser,
  clampPagination,
  formatNumber,
  formatTimestamp,
  getRoleOptionsForUser,
  getUserAccountStatus,
} from "./adminWorkspace.utils";

const STATUS_FILTER_OPTIONS = [
  { value: "ALL", label: "All Status" },
  { value: "ACTIVE", label: "Active" },
  { value: "SUSPENDED", label: "Suspended" },
  { value: "LOCKED", label: "Locked" },
];

const ROLE_FILTER_OPTIONS = [
  { value: "ALL", label: "All Roles" },
  { value: "SUPERADMIN", label: "SUPERADMIN" },
  { value: "ADMIN", label: "ADMIN" },
  { value: "OPERATOR", label: "OPERATOR" },
  { value: "USER", label: "USER" },
];

const SORT_OPTIONS = [
  { value: "newest", label: "Newest First" },
  { value: "oldest", label: "Oldest First" },
  { value: "ai_tokens", label: "Most AI Tokens" },
  { value: "ai_usage", label: "Most AI Requests" },
  { value: "name", label: "Name (A–Z)" },
];

function UsersTableSkeleton() {
  return (
    <div
      className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4 space-y-3"
      aria-label="Loading users"
    >
      {Array.from({ length: 6 }).map((_, idx) => (
        <div
          key={idx}
          className="flex items-center justify-between gap-4 py-2 border-b border-[var(--color-border)] last:border-0"
        >
          <div className="space-y-1.5">
            <Skeleton className="h-3.5 w-40" />
            <Skeleton className="h-3 w-52" />
          </div>
          <Skeleton className="h-7 w-24" />
          <Skeleton className="h-6 w-20" />
          <Skeleton className="h-8 w-28" />
        </div>
      ))}
    </div>
  );
}

export default function AdminUsersTab() {
  const { userId: currentUserId, systemRole, isSuperAdmin } = useAuth();
  const { showToast } = useToast();

  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("ALL");
  const [roleFilter, setRoleFilter] = useState("ALL");
  const [sortBy, setSortBy] = useState("newest");
  const [page, setPage] = useState(1);

  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(null);
  const [mutating, setMutating] = useState(false);
  const [confirmState, setConfirmState] = useState(null);
  const [inspectedUserId, setInspectedUserId] = useState(null);
  const [detailRefreshKey, setDetailRefreshKey] = useState(0);
  const [grantModalUser, setGrantModalUser] = useState(null);

  const isMountedRef = useRef(true);
  const usersReqSeqRef = useRef(0);
  const lastDebouncedSearchRef = useRef("");

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const trimmed = searchInput.trim();
    if (trimmed === lastDebouncedSearchRef.current) {
      return undefined;
    }
    const timer = setTimeout(() => {
      lastDebouncedSearchRef.current = trimmed;
      setDebouncedSearch(trimmed);
      setPage(1);
    }, 250);
    return () => clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    let alive = true;
    const seq = ++usersReqSeqRef.current;

    (async () => {
      try {
        const result = await getAdminUsersApi({
          search: debouncedSearch,
          status: statusFilter,
          role: roleFilter,
          sort: sortBy,
          page,
          limit: DEFAULT_ADMIN_PAGE_SIZE,
        });
        if (!alive || seq !== usersReqSeqRef.current) return;
        setData(result);
        setError(null);
        const nextUsers = Array.isArray(result?.users) ? result.users : [];
        const rawTotalPages = Number(result?.pagination?.totalPages);
        if (nextUsers.length === 0 && Number.isFinite(rawTotalPages) && rawTotalPages >= 0) {
          const targetPage = Math.max(1, rawTotalPages);
          if (page > targetPage) {
            setPage(targetPage);
          }
        }
      } catch (err) {
        console.error("[AdminUsersTab] Failed to load users:", err);
        if (!alive || seq !== usersReqSeqRef.current) return;
        setError(err.message || "Failed to load user directory.");
      } finally {
        if (alive && seq === usersReqSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [debouncedSearch, statusFilter, roleFilter, sortBy, page]);

  const reloadUsers = useCallback(async () => {
    const seq = ++usersReqSeqRef.current;
    setRefreshing(true);
    try {
      const result = await getAdminUsersApi({
        search: debouncedSearch,
        status: statusFilter,
        role: roleFilter,
        sort: sortBy,
        page,
        limit: DEFAULT_ADMIN_PAGE_SIZE,
      });
      if (!isMountedRef.current || seq !== usersReqSeqRef.current) return;
      setData(result);
      setError(null);
      setLoading(false);
      setDetailRefreshKey((k) => k + 1);
      const nextUsers = Array.isArray(result?.users) ? result.users : [];
      const rawTotalPages = Number(result?.pagination?.totalPages);
      if (nextUsers.length === 0 && Number.isFinite(rawTotalPages) && rawTotalPages >= 0) {
        const targetPage = Math.max(1, rawTotalPages);
        if (page > targetPage) {
          setPage(targetPage);
        }
      }
    } catch (err) {
      console.error("[AdminUsersTab] Failed to reload users:", err);
      if (!isMountedRef.current || seq !== usersReqSeqRef.current) return;
      const message = err.message || "Failed to refresh users.";
      setError(message);
      showToast({
        type: "error",
        title: "Refresh Failed",
        message,
      });
    } finally {
      if (isMountedRef.current && seq === usersReqSeqRef.current) {
        setRefreshing(false);
      }
    }
  }, [debouncedSearch, statusFilter, roleFilter, sortBy, page, showToast]);

  const handleSearchChange = (event) => {
    setSearchInput(event.target.value);
  };

  const handleStatusChange = (event) => {
    setStatusFilter(event.target.value);
    setPage(1);
  };

  const handleRoleFilterChange = (event) => {
    setRoleFilter(event.target.value);
    setPage(1);
  };

  const handleSortChange = (event) => {
    setSortBy(event.target.value);
    setPage(1);
  };

  const handleRequestRoleChange = (targetUser, nextRole) => {
    if (!nextRole || nextRole === targetUser.systemRole) return;
    setConfirmState({
      type: "role",
      user: targetUser,
      nextRole,
    });
  };

  const handleConfirmAction = async () => {
    if (!confirmState || mutating) return;
    const { type, user: targetUser, nextRole } = confirmState;
    setMutating(true);

    try {
      if (type === "suspend") {
        const nextSuspended = !targetUser.isSuspended;
        await suspendUserApi(targetUser.id, nextSuspended);
        showToast({
          type: "success",
          title: nextSuspended ? "User Suspended" : "User Unsuspended",
          message: `${targetUser.email} has been ${nextSuspended ? "suspended" : "unsuspended"}.`,
        });
      } else if (type === "unlock") {
        await unlockUserApi(targetUser.id);
        showToast({
          type: "success",
          title: "Account Unlocked",
          message: `Failed-login lock cleared for ${targetUser.email}.`,
        });
      } else if (type === "role") {
        await updateUserRoleApi(targetUser.id, nextRole);
        showToast({
          type: "success",
          title: "System Role Updated",
          message: `${targetUser.email} role changed to ${nextRole}.`,
        });
      } else if (type === "reset-ai") {
        await resetUserAiUsageApi(targetUser.id);
        showToast({
          type: "success",
          title: "User Quota Reset",
          message: `Daily AI usage counter reset for ${targetUser.email}.`,
        });
      }

      setConfirmState(null);
      await reloadUsers();
    } catch (err) {
      console.error("[AdminUsersTab] User action failed:", err);
      showToast({
        type: "error",
        title: err.status === 403 ? "Permission Denied" : "Action Failed",
        message: err.message || "Could not complete the requested user action.",
      });
    } finally {
      setMutating(false);
    }
  };

  const users = Array.isArray(data?.users) ? data.users : [];
  const summary = data?.summary || { total: 0, active: 0, suspended: 0, locked: 0 };
  const pagination = clampPagination(data?.pagination);
  const showEmptyPagination =
    users.length === 0 &&
    (pagination.total > 0 || pagination.totalPages > 1 || page > 1);

  const summaryItems = [
    { key: "ALL", label: "Total", value: summary.total, tone: "text-[var(--color-text)]" },
    { key: "ACTIVE", label: "Active", value: summary.active, tone: "text-emerald-500" },
    { key: "SUSPENDED", label: "Suspended", value: summary.suspended, tone: "text-rose-500" },
    { key: "LOCKED", label: "Locked", value: summary.locked, tone: "text-amber-500" },
  ];

  const getDialogProps = () => {
    if (!confirmState) return null;
    const { type, user: targetUser, nextRole } = confirmState;
    if (type === "suspend") {
      const willSuspend = !targetUser.isSuspended;
      return {
        title: willSuspend ? "Suspend User Account" : "Unsuspend User Account",
        message: willSuspend
          ? `Suspend ${targetUser.email}? Active sessions will be revoked and login blocked.`
          : `Restore platform access for ${targetUser.email}?`,
        confirmText: willSuspend ? "Suspend User" : "Unsuspend User",
        variant: willSuspend ? "danger" : "primary",
        icon: willSuspend ? Ban : UserCheck,
      };
    }
    if (type === "unlock") {
      return {
        title: "Unlock User Account",
        message: `Clear failed login attempts and unlock ${targetUser.email}?`,
        confirmText: "Unlock Account",
        variant: "warning",
        icon: LockOpen,
      };
    }
    if (type === "reset-ai") {
      return {
        title: "Reset User Daily AI Usage",
        message: `Reset today's AI request counter for ${targetUser.email} back to 0?`,
        confirmText: "Reset User Quota",
        variant: "warning",
        icon: RotateCcw,
      };
    }
    return {
      title: "Change System Role",
      message: `Change ${targetUser.email} from ${targetUser.systemRole} to ${nextRole}?`,
      confirmText: "Change Role",
      variant: "warning",
      icon: ShieldCheck,
    };
  };

  const dialogProps = getDialogProps();

  return (
    <div className="space-y-5">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold tracking-tight text-[var(--color-text)]">
            User Management
          </h2>
          <p className="text-sm text-[var(--color-text-muted)]">
            Search platform accounts, inspect activity &amp; audit logs, manage lockouts, and configure system roles.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {summaryItems.map((item) => {
            const isSelected = statusFilter === item.key;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => {
                  setStatusFilter(item.key);
                  setPage(1);
                }}
                className={`inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-xs transition-colors duration-150 cursor-pointer ${
                  isSelected
                    ? "border-[var(--color-primary)] bg-[var(--color-surface-secondary)]"
                    : "border-[var(--color-border)] bg-[var(--color-surface)] hover:bg-[var(--color-surface-secondary)]"
                }`}
              >
                <span className="text-[var(--color-text-muted)]">{item.label}</span>
                <span className={`font-mono font-semibold tabular-nums ${item.tone}`}>
                  {formatNumber(item.value)}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {!isSuperAdmin && (
        <div
          data-testid="admin-role-permission-notice"
          className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-secondary)] px-4 py-2.5 flex items-center gap-2.5 text-xs text-[var(--color-text-secondary)]"
        >
          <Info className="w-4 h-4 text-[var(--color-primary)] shrink-0" />
          <span>
            Signed in as <strong className="font-mono">{systemRole || "ADMIN"}</strong>. System role changes are restricted to{" "}
            <strong className="font-mono">SUPERADMIN</strong> accounts.
          </span>
        </div>
      )}

      <Card className="py-4 gap-4">
        <CardContent className="flex flex-col lg:flex-row items-stretch lg:items-center justify-between gap-3">
          <div className="relative flex-1 min-w-0">
            <Search
              className="w-4 h-4 text-[var(--color-text-muted)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <Input
              type="search"
              value={searchInput}
              onChange={handleSearchChange}
              placeholder="Search users by name or email..."
              aria-label="Search users by name or email"
              data-testid="admin-users-search"
              className="pl-9"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <div className="w-36">
              <NativeSelect
                value={statusFilter}
                onChange={handleStatusChange}
                aria-label="Filter users by status"
                data-testid="admin-users-status-filter"
              >
                {STATUS_FILTER_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </NativeSelect>
            </div>

            <div className="w-36">
              <NativeSelect
                value={roleFilter}
                onChange={handleRoleFilterChange}
                aria-label="Filter users by system role"
                data-testid="admin-users-role-filter"
              >
                {ROLE_FILTER_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </NativeSelect>
            </div>

            <div className="w-40">
              <NativeSelect
                value={sortBy}
                onChange={handleSortChange}
                aria-label="Sort users"
                data-testid="admin-users-sort-filter"
              >
                {SORT_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </NativeSelect>
            </div>

            <Button
              variant="secondary"
              size="sm"
              onClick={reloadUsers}
              loading={refreshing}
              data-testid="admin-users-refresh"
            >
              {!refreshing && <RefreshCw className="w-3.5 h-3.5" />}
              <span>Refresh</span>
            </Button>
          </div>
        </CardContent>
      </Card>

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-rose-500/20 bg-rose-500/10 px-4 py-3 flex items-center justify-between gap-4 text-sm text-rose-500"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span className="truncate">{error}</span>
          </div>
          <Button variant="outline" size="sm" onClick={reloadUsers} loading={refreshing}>
            Retry
          </Button>
        </div>
      )}

      {loading && !data ? (
        <UsersTableSkeleton />
      ) : users.length === 0 ? (
        <div className="space-y-3">
          <div className="rounded-lg border border-dashed border-[var(--color-border)] bg-[var(--color-surface)] p-10 text-center space-y-2">
            <p className="text-sm font-medium text-[var(--color-text)]">
              No matching users found
            </p>
            <p className="text-xs text-[var(--color-text-muted)]">
              Try clearing the search query or switching the status/role filter.
            </p>
          </div>
          {showEmptyPagination && (
            <Card className="py-0 gap-0 overflow-hidden">
              <div className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-[var(--color-text-muted)]">
                <span className="font-mono tabular-nums">
                  Showing {formatNumber(users.length)} of{" "}
                  {formatNumber(pagination.total)} matching accounts
                </span>

                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!pagination.canPrev || refreshing}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                    <span>Prev</span>
                  </Button>
                  <span className="px-2 font-mono tabular-nums text-[var(--color-text-secondary)]">
                    Page {formatNumber(pagination.page)} of{" "}
                    {formatNumber(pagination.displayTotalPages)}
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!pagination.canNext || refreshing}
                    onClick={() => setPage((p) => p + 1)}
                  >
                    <span>Next</span>
                    <ChevronRight className="w-3.5 h-3.5" />
                  </Button>
                </div>
              </div>
            </Card>
          )}
        </div>
      ) : (
        <Card className="py-0 gap-0 overflow-hidden">
          <Table data-testid="admin-users-table">
            <TableHeader>
              <TableRow>
                <TableHead>User</TableHead>
                <TableHead>System Role</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Workspace</TableHead>
                <TableHead className="text-right">AI Usage &amp; Tokens</TableHead>
                <TableHead>Created</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {users.map((u) => {
                const statusMeta = getUserAccountStatus(u);
                const isSelf = u.id === currentUserId;
                const roleEditable = canEditUserRole({
                  actorRole: systemRole,
                  actorIsSuperAdmin: isSuperAdmin,
                  actorUserId: currentUserId,
                  targetUserId: u.id,
                });
                const roleOptions = getRoleOptionsForUser(u.systemRole);
                const showUnlock = canUnlockUser(u);
                const tokenQuotaLimit = Number(u.aiTokenQuotaLimit ?? 100_000);
                const tokenUsed = Number(u.aiTokenUsage || 0);
                const roleDisabledReason = isSelf
                  ? "You cannot change your own system role"
                  : !isSuperAdmin
                    ? "Only SUPERADMIN accounts can modify system roles"
                    : undefined;

                return (
                  <TableRow key={u.id} data-testid={`admin-user-row-${u.id}`}>
                    <TableCell>
                      <div className="flex items-center gap-2.5">
                        <div className="w-8 h-8 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] flex items-center justify-center font-mono text-[11px] font-semibold text-[var(--color-text-secondary)] shrink-0">
                          {(u.name || u.email || "?").slice(0, 2).toUpperCase()}
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => setInspectedUserId(u.id)}
                              className="font-medium text-[var(--color-text)] hover:text-[var(--color-primary)] transition-colors truncate max-w-[170px] text-left cursor-pointer"
                            >
                              {u.name || "Unnamed User"}
                            </button>
                            {isSelf && (
                              <Badge variant="outline" className="text-[10px]">
                                You
                              </Badge>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5 text-xs font-mono text-[var(--color-text-muted)]">
                            <span className="truncate max-w-[200px]">{u.email}</span>
                            {u.authProvider === "GITHUB" ? (
                              <GitBranch className="w-3 h-3 shrink-0" title="GitHub OAuth" />
                            ) : (
                              <Mail className="w-3 h-3 shrink-0" title="Email Auth" />
                            )}
                          </div>
                        </div>
                      </div>
                    </TableCell>

                    <TableCell>
                      <div
                        className="flex items-center gap-1.5 w-40"
                        title={roleDisabledReason}
                      >
                        <NativeSelect
                          value={u.systemRole}
                          disabled={!roleEditable || mutating}
                          onChange={(event) =>
                            handleRequestRoleChange(u, event.target.value)
                          }
                          aria-label={`System role for ${u.email}`}
                          data-testid={`admin-user-role-select-${u.id}`}
                          className="h-8 text-xs font-mono"
                        >
                          {roleOptions.map((opt) => (
                            <option
                              key={opt.value}
                              value={opt.value}
                              disabled={opt.disabled}
                            >
                              {opt.label}
                            </option>
                          ))}
                        </NativeSelect>
                        {!roleEditable && (
                          <Lock
                            className="w-3.5 h-3.5 text-[var(--color-text-muted)] shrink-0"
                            aria-hidden="true"
                          />
                        )}
                      </div>
                    </TableCell>

                    <TableCell>
                      <div className="flex flex-col items-start gap-1">
                        <Badge variant={statusMeta.badgeVariant}>
                          {statusMeta.label}
                        </Badge>
                        {Number(u.failedLoginAttempts) > 0 && (
                          <span className="text-[11px] font-mono tabular-nums text-[var(--color-text-muted)]">
                            {formatNumber(u.failedLoginAttempts)} failed attempts
                          </span>
                        )}
                      </div>
                    </TableCell>

                    <TableCell className="text-right font-mono tabular-nums text-xs text-[var(--color-text-secondary)] whitespace-nowrap">
                      <div>{formatNumber(u.projectCount)} proj</div>
                      <div className="text-[var(--color-text-muted)]">
                        {formatNumber(u.jobCount)} jobs
                      </div>
                    </TableCell>

                    <TableCell className="text-right font-mono tabular-nums text-xs text-[var(--color-text-secondary)] whitespace-nowrap">
                      <div>{formatNumber(u.aiUsageCount)} req</div>
                      <div className="text-[var(--color-text-muted)]">
                        {formatNumber(tokenUsed)} / {formatNumber(tokenQuotaLimit)} tok
                      </div>
                    </TableCell>

                    <TableCell className="font-mono tabular-nums text-xs text-[var(--color-text-muted)] whitespace-nowrap">
                      {formatTimestamp(u.createdAt)}
                    </TableCell>

                    <TableCell className="text-right">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => setInspectedUserId(u.id)}
                          data-testid={`admin-user-inspect-${u.id}`}
                          title="Inspect account details & audit log"
                        >
                          <Eye className="w-3.5 h-3.5" />
                          <span>Details</span>
                        </Button>
                        {showUnlock && (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={mutating}
                            onClick={() =>
                              setConfirmState({ type: "unlock", user: u })
                            }
                            data-testid={`admin-user-unlock-${u.id}`}
                          >
                            <LockOpen className="w-3.5 h-3.5" />
                            <span>Unlock</span>
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant={u.isSuspended ? "secondary" : "destructive"}
                          disabled={isSelf || mutating}
                          onClick={() =>
                            setConfirmState({ type: "suspend", user: u })
                          }
                          data-testid={`admin-user-suspend-${u.id}`}
                          title={
                            isSelf
                              ? "You cannot suspend your own account"
                              : undefined
                          }
                        >
                          {u.isSuspended ? (
                            <UserCheck className="w-3.5 h-3.5" />
                          ) : (
                            <Ban className="w-3.5 h-3.5" />
                          )}
                          <span>{u.isSuspended ? "Unsuspend" : "Suspend"}</span>
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>

          <div className="border-t border-[var(--color-border)] px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-[var(--color-text-muted)]">
            <span className="font-mono tabular-nums">
              Showing {formatNumber(users.length)} of{" "}
              {formatNumber(pagination.total)} matching accounts
            </span>

            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={!pagination.canPrev || refreshing}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                <ChevronLeft className="w-3.5 h-3.5" />
                <span>Prev</span>
              </Button>
              <span className="px-2 font-mono tabular-nums text-[var(--color-text-secondary)]">
                Page {formatNumber(pagination.page)} of{" "}
                {formatNumber(pagination.displayTotalPages)}
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={!pagination.canNext || refreshing}
                onClick={() => setPage((p) => p + 1)}
              >
                <span>Next</span>
                <ChevronRight className="w-3.5 h-3.5" />
              </Button>
            </div>
          </div>
        </Card>
      )}

      <AdminUserDetailSheet
        userId={inspectedUserId}
        currentUserId={currentUserId}
        refreshKey={detailRefreshKey}
        onClose={() => setInspectedUserId(null)}
        onRequestSuspend={(u) => setConfirmState({ type: "suspend", user: u })}
        onRequestUnlock={(u) => setConfirmState({ type: "unlock", user: u })}
        onRequestGrantTokens={(u) => setGrantModalUser(u)}
        onRequestResetAiUsage={(u) => setConfirmState({ type: "reset-ai", user: u })}
      />

      <GrantAiTokensModal
        user={grantModalUser}
        isOpen={Boolean(grantModalUser)}
        onClose={() => setGrantModalUser(null)}
        onSuccess={async () => {
          await reloadUsers();
        }}
      />

      <ConfirmDialog
        isOpen={Boolean(confirmState)}
        onClose={() => {
          if (!mutating) setConfirmState(null);
        }}
        onConfirm={handleConfirmAction}
        loading={mutating}
        title={dialogProps?.title || ""}
        message={dialogProps?.message || ""}
        confirmText={dialogProps?.confirmText || "Confirm"}
        cancelText="Cancel"
        variant={dialogProps?.variant || "warning"}
        icon={dialogProps?.icon}
      />
    </div>
  );
}

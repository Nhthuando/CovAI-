import React, { useState, useEffect, useCallback, useRef } from "react";
import {
  Users,
  Search,
  Shield,
  Ban,
  CheckCircle2,
  RefreshCw,
  RotateCcw,
  ChevronLeft,
  ChevronRight,
  Key,
  AlertTriangle,
  X,
  Check,
  Lock,
} from "lucide-react";
import { adminService } from "../../services/admin.service.js";
import { useAuth } from "../../hooks/useAuth.js";
import { useToast } from "../../components/dashboard/ToastContext.jsx";

const ROLE_META = {
  ADMIN: {
    label: "ADMIN",
    title: "Administrator",
    scope: "Admin Console only (blocked from User Workspace)",
    description:
      "Full platform governance: manage users, roles, database explorer, BullMQ queues, AI quotas, and audit logs.",
    badgeClass:
      "bg-emerald-500/10 text-emerald-400 border-emerald-500/25",
    dotClass: "bg-emerald-400",
  },
  OPERATOR: {
    label: "OPERATOR",
    title: "Operator",
    scope: "Read-only Admin Console monitoring",
    description:
      "Inspect database tables, system health telemetry, and audit logs. Cannot modify user roles or delete data.",
    badgeClass:
      "bg-amber-500/10 text-amber-400 border-amber-500/25",
    dotClass: "bg-amber-400",
  },
  USER: {
    label: "USER",
    title: "Standard User",
    scope: "Developer Workspace only (/projects, /main-editor)",
    description:
      "Standard developer account with access to repositories, Unit/Integration/System testing, and AI generation. No Admin Console access.",
    badgeClass:
      "bg-slate-500/10 text-slate-300 border-slate-500/25",
    dotClass: "bg-slate-400",
  },
};

const ROLE_OPTIONS = ["ADMIN", "OPERATOR", "USER"];

/**
 * AdminUserManagement — Dense Operator View for User & Access Governance
 */
export default function AdminUserManagement() {
  const { userId: currentUserId, systemRole: currentActorRole } = useAuth();
  const { showToast } = useToast();
  const searchInputRef = useRef(null);

  const [users, setUsers] = useState([]);
  const [aggregates, setAggregates] = useState({
    total: 0,
    active: 0,
    suspended: 0,
    byRole: { ADMIN: 0, OPERATOR: 0, USER: 0 },
  });
  const [meta, setMeta] = useState({ page: 1, limit: 20, total: 0, totalPages: 1 });
  const [searchQuery, setSearchQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [isLoading, setIsLoading] = useState(false);

  // Modals state
  const [roleModalUser, setRoleModalUser] = useState(null);
  const [pendingRole, setPendingRole] = useState("USER");
  const [quotaModalUser, setQuotaModalUser] = useState(null);
  const [extraTokens, setExtraTokens] = useState(10000);
  const [suspendModalUser, setSuspendModalUser] = useState(null);
  const [suspendReason, setSuspendReason] = useState("");
  const [isUpdating, setIsUpdating] = useState(false);

  const canManageRoles = currentActorRole === "ADMIN";

  const fetchUsers = useCallback(
    async (pageToLoad = 1) => {
      setIsLoading(true);
      try {
        const res = await adminService.listUsers({
          page: pageToLoad,
          limit: meta.limit,
          q: searchQuery.trim() || undefined,
          role: roleFilter || undefined,
          suspended: statusFilter === "" ? undefined : statusFilter === "suspended",
        });
        setUsers(res.users || []);
        if (res.aggregates && typeof res.aggregates.total === "number") {
          setAggregates(res.aggregates);
        }
        setMeta(res.meta || { page: 1, limit: 20, total: 0, totalPages: 1 });
      } catch (err) {
        console.error("[AdminUserManagement] Error loading users:", err);
        showToast({
          type: "error",
          title: "Failed to load users",
          message: err.message || "Could not retrieve account directory.",
        });
      } finally {
        setIsLoading(false);
      }
    },
    [meta.limit, searchQuery, roleFilter, statusFilter, showToast],
  );

  useEffect(() => {
    fetchUsers(1);
  }, [roleFilter, statusFilter]);

  // Keyboard shortcuts: "/" focuses search, "Escape" closes modals
  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        setRoleModalUser(null);
        setQuotaModalUser(null);
        setSuspendModalUser(null);
        return;
      }
      if (
        e.key === "/" &&
        document.activeElement?.tagName !== "INPUT" &&
        document.activeElement?.tagName !== "TEXTAREA" &&
        document.activeElement?.tagName !== "SELECT"
      ) {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleSearch = (e) => {
    e.preventDefault();
    fetchUsers(1);
  };

  const openRoleModal = (user, initialRole = user.systemRole) => {
    setRoleModalUser(user);
    setPendingRole(initialRole);
  };

  const handleSaveRole = async () => {
    if (!roleModalUser || isUpdating) return;
    if (pendingRole === roleModalUser.systemRole) {
      setRoleModalUser(null);
      return;
    }

    setIsUpdating(true);
    try {
      await adminService.updateUserRole(roleModalUser.id, pendingRole);
      showToast({
        type: "success",
        title: "Role Updated",
        message: `${roleModalUser.email} is now ${pendingRole}.`,
      });
      setRoleModalUser(null);
      fetchUsers(meta.page);
    } catch (err) {
      showToast({
        type: "error",
        title: "Role Update Failed",
        message: err.message || "Could not update user role.",
      });
    } finally {
      setIsUpdating(false);
    }
  };

  const handleConfirmSuspend = async () => {
    if (!suspendModalUser || isUpdating) return;
    const nextSuspended = !suspendModalUser.isSuspended;
    setIsUpdating(true);
    try {
      await adminService.updateUserStatus(
        suspendModalUser.id,
        nextSuspended,
        suspendReason.trim() ||
          (nextSuspended ? "Admin manual suspension" : "Admin reactivated account"),
      );
      showToast({
        type: "success",
        title: nextSuspended ? "Account Suspended" : "Account Activated",
        message: `${suspendModalUser.email} is now ${nextSuspended ? "SUSPENDED" : "ACTIVE"}.`,
      });
      setSuspendModalUser(null);
      setSuspendReason("");
      fetchUsers(meta.page);
    } catch (err) {
      showToast({
        type: "error",
        title: "Status Update Failed",
        message: err.message || "Could not update account status.",
      });
    } finally {
      setIsUpdating(false);
    }
  };

  const handleResetQuota = async () => {
    if (!quotaModalUser || isUpdating) return;
    setIsUpdating(true);
    try {
      await adminService.resetUserQuota(quotaModalUser.id, {
        resetDailyCount: true,
        extraTokens: parseInt(extraTokens, 10) || 0,
      });
      showToast({
        type: "success",
        title: "Quota Updated",
        message: `Daily quota reset and ${Number(extraTokens || 0).toLocaleString()} tokens credited to ${quotaModalUser.email}.`,
      });
      setQuotaModalUser(null);
      fetchUsers(meta.page);
    } catch (err) {
      showToast({
        type: "error",
        title: "Quota Update Failed",
        message: err.message || "Could not update user quota.",
      });
    } finally {
      setIsUpdating(false);
    }
  };

  const hasActiveFilters = Boolean(searchQuery.trim() || roleFilter || statusFilter);

  const clearFilters = () => {
    setSearchQuery("");
    setRoleFilter("");
    setStatusFilter("");
  };

  return (
    <div className="p-4 sm:p-6 h-full flex flex-col gap-4 max-w-[1600px] mx-auto overflow-hidden">
      {/* 1. Compact Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 pb-3 border-b border-[var(--admin-border-subtle)] flex-shrink-0">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-lg font-semibold tracking-tight text-[var(--admin-text-high)]">
              User &amp; Access Governance
            </h1>
            <span className="px-2 py-0.5 rounded text-[11px] font-mono tabular-nums bg-[var(--admin-surface-raised)] border border-[var(--admin-border-subtle)] text-[var(--admin-accent-primary)]">
              {aggregates.total || meta.total} total
            </span>
          </div>
          <p className="text-xs text-[var(--admin-text-medium)] mt-0.5">
            Assign system roles (ADMIN, OPERATOR, USER), manage account status, and govern AI token quotas.
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <form onSubmit={handleSearch} className="relative">
            <Search
              size={13}
              className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--admin-text-low)] pointer-events-none"
            />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search email, name, ID..."
              className="h-8 pl-8 pr-8 text-xs font-mono rounded-md bg-[var(--admin-surface-raised)] border border-[var(--admin-border-strong)] text-[var(--admin-text-high)] focus:outline-none focus:border-[var(--admin-accent-primary)] w-52 sm:w-64"
            />
            <kbd className="absolute right-2 top-1/2 -translate-y-1/2 px-1 py-0.5 rounded text-[10px] font-mono bg-[var(--admin-surface-base)] border border-[var(--admin-border-subtle)] text-[var(--admin-text-low)] pointer-events-none">
              /
            </kbd>
          </form>

          <select
            aria-label="Filter by role"
            value={roleFilter}
            onChange={(e) => setRoleFilter(e.target.value)}
            className="h-8 px-2.5 text-xs rounded-md bg-[var(--admin-surface-raised)] border border-[var(--admin-border-strong)] text-[var(--admin-text-high)] font-mono focus:outline-none focus:border-[var(--admin-accent-primary)] cursor-pointer"
          >
            <option value="">All Roles</option>
            <option value="ADMIN">ADMIN</option>
            <option value="OPERATOR">OPERATOR</option>
            <option value="USER">USER</option>
          </select>

          <select
            aria-label="Filter by status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="h-8 px-2.5 text-xs rounded-md bg-[var(--admin-surface-raised)] border border-[var(--admin-border-strong)] text-[var(--admin-text-high)] font-mono focus:outline-none focus:border-[var(--admin-accent-primary)] cursor-pointer"
          >
            <option value="">All Statuses</option>
            <option value="active">Active Only</option>
            <option value="suspended">Suspended Only</option>
          </select>

          {hasActiveFilters && (
            <button
              type="button"
              onClick={clearFilters}
              className="h-8 px-2.5 text-xs rounded-md border border-[var(--admin-border-subtle)] text-[var(--admin-text-medium)] hover:text-[var(--admin-text-high)] hover:bg-[var(--admin-surface-overlay)] inline-flex items-center gap-1 transition-colors duration-150 cursor-pointer"
            >
              <X size={12} />
              <span>Clear</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => fetchUsers(meta.page)}
            disabled={isLoading}
            className="h-8 w-8 rounded-md bg-[var(--admin-surface-raised)] text-[var(--admin-text-medium)] hover:text-[var(--admin-text-high)] border border-[var(--admin-border-subtle)] inline-flex items-center justify-center transition-colors duration-150 cursor-pointer disabled:opacity-50"
            title="Refresh Users"
          >
            <RefreshCw size={13} className={isLoading ? "animate-spin" : ""} />
          </button>
        </div>
      </div>

      {/* 2. Dense KPI Metric Strip (Clickable Quick Filters) */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 flex-shrink-0">
        <button
          type="button"
          onClick={() => {
            setRoleFilter("");
            setStatusFilter("");
          }}
          className={`text-left p-3 rounded-lg border transition-colors duration-150 cursor-pointer ${
            roleFilter === "" && statusFilter === ""
              ? "bg-[var(--admin-surface-raised)] border-[var(--admin-accent-primary)]/50"
              : "bg-[var(--admin-surface-raised)]/60 border-[var(--admin-border-subtle)] hover:border-[var(--admin-border-strong)]"
          }`}
        >
          <div className="flex items-center justify-between text-[11px] font-mono uppercase tracking-wider text-[var(--admin-text-low)]">
            <span>Total Accounts</span>
            <Users size={13} />
          </div>
          <div className="mt-1.5 text-xl font-bold font-mono tabular-nums text-[var(--admin-text-high)]">
            {aggregates.total}
          </div>
          <div className="text-[11px] text-[var(--admin-text-medium)] font-mono tabular-nums mt-0.5">
            {aggregates.active} active
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setRoleFilter(roleFilter === "ADMIN" ? "" : "ADMIN");
            setStatusFilter("");
          }}
          className={`text-left p-3 rounded-lg border transition-colors duration-150 cursor-pointer ${
            roleFilter === "ADMIN"
              ? "bg-[var(--admin-surface-raised)] border-emerald-500/50"
              : "bg-[var(--admin-surface-raised)]/60 border-[var(--admin-border-subtle)] hover:border-[var(--admin-border-strong)]"
          }`}
        >
          <div className="flex items-center justify-between text-[11px] font-mono uppercase tracking-wider text-[var(--admin-text-low)]">
            <span>Administrators</span>
            <Shield size={13} className="text-emerald-400" />
          </div>
          <div className="mt-1.5 text-xl font-bold font-mono tabular-nums text-emerald-400">
            {aggregates.byRole?.ADMIN || 0}
          </div>
          <div className="text-[11px] text-[var(--admin-text-medium)] mt-0.5">
            Admin Console only
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setRoleFilter(roleFilter === "USER" ? "" : "USER");
            setStatusFilter("");
          }}
          className={`text-left p-3 rounded-lg border transition-colors duration-150 cursor-pointer ${
            roleFilter === "USER"
              ? "bg-[var(--admin-surface-raised)] border-sky-500/50"
              : "bg-[var(--admin-surface-raised)]/60 border-[var(--admin-border-subtle)] hover:border-[var(--admin-border-strong)]"
          }`}
        >
          <div className="flex items-center justify-between text-[11px] font-mono uppercase tracking-wider text-[var(--admin-text-low)]">
            <span>Standard Users</span>
            <CheckCircle2 size={13} className="text-sky-400" />
          </div>
          <div className="mt-1.5 text-xl font-bold font-mono tabular-nums text-[var(--admin-text-high)]">
            {aggregates.byRole?.USER || 0}
          </div>
          <div className="text-[11px] text-[var(--admin-text-medium)] font-mono tabular-nums mt-0.5">
            {aggregates.byRole?.OPERATOR || 0} operators
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setStatusFilter(statusFilter === "suspended" ? "" : "suspended");
            setRoleFilter("");
          }}
          className={`text-left p-3 rounded-lg border transition-colors duration-150 cursor-pointer ${
            statusFilter === "suspended"
              ? "bg-[var(--admin-surface-raised)] border-rose-500/50"
              : "bg-[var(--admin-surface-raised)]/60 border-[var(--admin-border-subtle)] hover:border-[var(--admin-border-strong)]"
          }`}
        >
          <div className="flex items-center justify-between text-[11px] font-mono uppercase tracking-wider text-[var(--admin-text-low)]">
            <span>Suspended</span>
            <Ban size={13} className="text-rose-400" />
          </div>
          <div className="mt-1.5 text-xl font-bold font-mono tabular-nums text-rose-400">
            {aggregates.suspended}
          </div>
          <div className="text-[11px] text-[var(--admin-text-medium)] mt-0.5">
            Blocked from login
          </div>
        </button>
      </div>

      {/* 3. Dense Governance Data Table */}
      <div className="flex-1 overflow-auto rounded-lg border border-[var(--admin-border-subtle)] bg-[var(--admin-surface-base)] relative">
        <table className="w-full border-collapse text-left text-xs">
          <thead className="sticky top-0 z-10 bg-[var(--admin-surface-raised)] border-b border-[var(--admin-border-strong)] text-[11px] font-semibold text-[var(--admin-text-medium)] uppercase tracking-wider font-mono">
            <tr>
              <th className="py-2 px-3 min-w-[240px]">User &amp; Identity</th>
              <th className="py-2 px-3 w-[170px]">System Role</th>
              <th className="py-2 px-3 w-[120px]">Status</th>
              <th className="py-2 px-3 w-[90px] text-right">Projects</th>
              <th className="py-2 px-3 w-[90px] text-right">Jobs</th>
              <th className="py-2 px-3 w-[120px] text-right">AI Tokens</th>
              <th className="py-2 px-3 w-[115px]">Created</th>
              <th className="py-2 px-3 w-[230px] text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--admin-border-subtle)]">
            {isLoading ? (
              Array.from({ length: 5 }).map((_, idx) => (
                <tr key={`skel-${idx}`} className="animate-pulse">
                  <td className="py-2.5 px-3">
                    <div className="h-4 w-44 bg-[var(--admin-surface-overlay)] rounded" />
                  </td>
                  <td className="py-2.5 px-3">
                    <div className="h-6 w-28 bg-[var(--admin-surface-overlay)] rounded" />
                  </td>
                  <td className="py-2.5 px-3">
                    <div className="h-5 w-16 bg-[var(--admin-surface-overlay)] rounded" />
                  </td>
                  <td className="py-2.5 px-3">
                    <div className="h-4 w-8 ml-auto bg-[var(--admin-surface-overlay)] rounded" />
                  </td>
                  <td className="py-2.5 px-3">
                    <div className="h-4 w-8 ml-auto bg-[var(--admin-surface-overlay)] rounded" />
                  </td>
                  <td className="py-2.5 px-3">
                    <div className="h-4 w-14 ml-auto bg-[var(--admin-surface-overlay)] rounded" />
                  </td>
                  <td className="py-2.5 px-3">
                    <div className="h-4 w-20 bg-[var(--admin-surface-overlay)] rounded" />
                  </td>
                  <td className="py-2.5 px-3">
                    <div className="h-6 w-36 ml-auto bg-[var(--admin-surface-overlay)] rounded" />
                  </td>
                </tr>
              ))
            ) : users.length === 0 ? (
              <tr>
                <td colSpan={8} className="py-14 text-center text-xs text-[var(--admin-text-medium)]">
                  No accounts match the active filters.
                  {hasActiveFilters && (
                    <button
                      type="button"
                      onClick={clearFilters}
                      className="ml-2 text-[var(--admin-accent-primary)] hover:underline cursor-pointer"
                    >
                      Reset filters
                    </button>
                  )}
                </td>
              </tr>
            ) : (
              users.map((u) => {
                const isSelf = u.id === currentUserId;
                const roleMeta = ROLE_META[u.systemRole] || ROLE_META.USER;

                return (
                  <tr
                    key={u.id}
                    className={`hover:bg-[var(--admin-surface-raised)]/70 transition-colors duration-75 ${
                      isSelf ? "bg-[var(--admin-accent-primary)]/[0.03]" : ""
                    }`}
                  >
                    {/* User Identity */}
                    <td className="py-2 px-3">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className="w-7 h-7 rounded-md bg-[var(--admin-surface-overlay)] border border-[var(--admin-border-strong)] flex items-center justify-center font-mono font-bold text-[11px] text-[var(--admin-accent-primary)] flex-shrink-0">
                          {(u.name || u.email || "?").charAt(0).toUpperCase()}
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="font-medium text-[var(--admin-text-high)] truncate">
                              {u.name || "Unnamed User"}
                            </span>
                            {isSelf && (
                              <span className="px-1.5 py-0.2 rounded text-[9px] font-mono font-semibold uppercase tracking-wider bg-sky-500/10 text-sky-400 border border-sky-500/25">
                                YOU
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] font-mono text-[var(--admin-text-medium)] truncate">
                            {u.email}
                          </div>
                        </div>
                      </div>
                    </td>

                    {/* Inline Role Selector */}
                    <td className="py-2 px-3">
                      {canManageRoles && !isSelf ? (
                        <select
                          aria-label={`System role for ${u.email}`}
                          value={u.systemRole}
                          onChange={(e) => openRoleModal(u, e.target.value)}
                          className={`h-7 px-2 rounded-md text-[11px] font-mono font-semibold border cursor-pointer focus:outline-none focus:ring-1 focus:ring-[var(--admin-accent-primary)] transition-colors duration-150 ${roleMeta.badgeClass}`}
                        >
                          {ROLE_OPTIONS.map((role) => (
                            <option
                              key={role}
                              value={role}
                              className="bg-[#11161D] text-[#F8FAFC]"
                            >
                              {role}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <span
                          title={
                            isSelf
                              ? "You cannot change your own role"
                              : "Only ADMIN accounts can modify roles"
                          }
                          className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-md text-[11px] font-mono font-semibold border ${roleMeta.badgeClass}`}
                        >
                          <span className={`w-1.5 h-1.5 rounded-full ${roleMeta.dotClass}`} />
                          <span>{u.systemRole}</span>
                          {isSelf && <Lock size={10} className="opacity-60" />}
                        </span>
                      )}
                    </td>

                    {/* Account Status */}
                    <td className="py-2 px-3">
                      {u.isSuspended ? (
                        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-[10px] font-mono font-semibold bg-rose-500/10 text-rose-400 border border-rose-500/25">
                          <span className="w-1.5 h-1.5 rounded-full bg-rose-400" />
                          <span>SUSPENDED</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-[10px] font-mono font-semibold bg-emerald-500/10 text-emerald-400 border border-emerald-500/25">
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                          <span>ACTIVE</span>
                        </span>
                      )}
                    </td>

                    {/* Projects */}
                    <td className="py-2 px-3 text-right font-mono tabular-nums text-[var(--admin-text-high)]">
                      {u._count?.projects || 0}
                    </td>

                    {/* Jobs */}
                    <td className="py-2 px-3 text-right font-mono tabular-nums text-[var(--admin-text-medium)]">
                      {u._count?.jobs || 0}
                    </td>

                    {/* AI Tokens */}
                    <td className="py-2 px-3 text-right font-mono tabular-nums text-[var(--admin-accent-telemetry)] font-medium">
                      {(u.aiTokenUsage || 0).toLocaleString()}
                    </td>

                    {/* Created At */}
                    <td className="py-2 px-3 font-mono tabular-nums text-[11px] text-[var(--admin-text-medium)]">
                      {new Date(u.createdAt).toLocaleDateString()}
                    </td>

                    {/* Explicit Labeled Actions */}
                    <td className="py-2 px-3 text-right">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          disabled={!canManageRoles || isSelf}
                          onClick={() => openRoleModal(u, u.systemRole)}
                          title={
                            isSelf
                              ? "Cannot change your own role"
                              : !canManageRoles
                                ? "ADMIN role required"
                                : "Change system role"
                          }
                          className="h-7 px-2 rounded-md text-[11px] font-medium inline-flex items-center gap-1 text-[var(--admin-text-medium)] hover:text-[var(--admin-accent-primary)] hover:bg-[var(--admin-surface-overlay)] border border-[var(--admin-border-subtle)] transition-colors duration-150 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          <Key size={11} />
                          <span>Role</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            setQuotaModalUser(u);
                            setExtraTokens(10000);
                          }}
                          title="Grant tokens / reset daily AI quota"
                          className="h-7 px-2 rounded-md text-[11px] font-medium inline-flex items-center gap-1 text-[var(--admin-text-medium)] hover:text-[var(--admin-accent-telemetry)] hover:bg-[var(--admin-surface-overlay)] border border-[var(--admin-border-subtle)] transition-colors duration-150 cursor-pointer"
                        >
                          <RotateCcw size={11} />
                          <span>Quota</span>
                        </button>

                        <button
                          type="button"
                          disabled={isSelf}
                          onClick={() => {
                            setSuspendModalUser(u);
                            setSuspendReason("");
                          }}
                          title={
                            isSelf
                              ? "Cannot suspend your own account"
                              : u.isSuspended
                                ? "Activate account"
                                : "Suspend account"
                          }
                          className={`h-7 px-2 rounded-md text-[11px] font-medium inline-flex items-center gap-1 border transition-colors duration-150 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                            u.isSuspended
                              ? "text-emerald-400 hover:bg-emerald-500/10 border-emerald-500/30"
                              : "text-rose-400 hover:bg-rose-500/10 border-rose-500/30"
                          }`}
                        >
                          <Ban size={11} />
                          <span>{u.isSuspended ? "Activate" : "Suspend"}</span>
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* 4. Compact Pagination Footer */}
      <div className="flex items-center justify-between px-3 py-2 rounded-lg bg-[var(--admin-surface-raised)] border border-[var(--admin-border-subtle)] text-xs flex-shrink-0">
        <div className="flex items-center gap-3 text-[var(--admin-text-medium)] font-mono tabular-nums text-[11px]">
          <span>
            Page <strong className="text-[var(--admin-text-high)]">{meta.page}</strong> of{" "}
            <strong className="text-[var(--admin-text-high)]">{meta.totalPages}</strong>
          </span>
          <span>·</span>
          <span>
            Showing <strong className="text-[var(--admin-accent-primary)]">{users.length}</strong> of{" "}
            <strong className="text-[var(--admin-text-high)]">{meta.total}</strong> matching
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={meta.page <= 1 || isLoading}
            onClick={() => fetchUsers(meta.page - 1)}
            className="h-7 px-2.5 rounded-md bg-[var(--admin-surface-base)] border border-[var(--admin-border-subtle)] text-[var(--admin-text-medium)] hover:text-[var(--admin-text-high)] inline-flex items-center gap-1 disabled:opacity-40 disabled:cursor-not-allowed transition-colors duration-150 cursor-pointer"
          >
            <ChevronLeft size={13} />
            <span>Prev</span>
          </button>
          <button
            type="button"
            disabled={meta.page >= meta.totalPages || isLoading}
            onClick={() => fetchUsers(meta.page + 1)}
            className="h-7 px-2.5 rounded-md bg-[var(--admin-surface-base)] border border-[var(--admin-border-subtle)] text-[var(--admin-text-medium)] hover:text-[var(--admin-text-high)] inline-flex items-center gap-1 disabled:opacity-40 disabled:cursor-not-allowed transition-colors duration-150 cursor-pointer"
          >
            <span>Next</span>
            <ChevronRight size={13} />
          </button>
        </div>
      </div>

      {/* 5. Role Change Modal with Permission Scope Preview */}
      {roleModalUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70">
          <div className="w-full max-w-md rounded-lg bg-[var(--admin-surface-raised)] border border-[var(--admin-border-strong)] overflow-hidden">
            <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--admin-border-subtle)]">
              <div className="flex items-center gap-2 text-sm font-semibold text-[var(--admin-text-high)]">
                <Key size={15} className="text-[var(--admin-accent-primary)]" />
                <span>Change System Role</span>
              </div>
              <button
                type="button"
                onClick={() => setRoleModalUser(null)}
                className="p-1 rounded-md text-[var(--admin-text-muted)] hover:text-[var(--admin-text-high)] hover:bg-[var(--admin-surface-overlay)] cursor-pointer"
              >
                <X size={14} />
              </button>
            </div>

            <div className="p-4 space-y-3">
              <div className="text-xs text-[var(--admin-text-medium)]">
                Target account:{" "}
                <span className="font-mono text-[var(--admin-text-high)] font-semibold">
                  {roleModalUser.email}
                </span>
                <span className="ml-2 font-mono text-[11px] text-[var(--admin-text-low)]">
                  (Current: {roleModalUser.systemRole})
                </span>
              </div>

              <div className="space-y-2">
                {ROLE_OPTIONS.map((roleKey) => {
                  const info = ROLE_META[roleKey];
                  const selected = pendingRole === roleKey;
                  return (
                    <button
                      key={roleKey}
                      type="button"
                      onClick={() => setPendingRole(roleKey)}
                      className={`w-full text-left p-3 rounded-md border transition-colors duration-150 cursor-pointer ${
                        selected
                          ? "bg-[var(--admin-surface-base)] border-[var(--admin-accent-primary)]"
                          : "bg-[var(--admin-surface-base)]/50 border-[var(--admin-border-subtle)] hover:border-[var(--admin-border-strong)]"
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <span
                            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold border ${info.badgeClass}`}
                          >
                            {info.label}
                          </span>
                          <span className="text-xs font-medium text-[var(--admin-text-high)]">
                            {info.title}
                          </span>
                        </div>
                        {selected && (
                          <Check size={14} className="text-[var(--admin-accent-primary)]" />
                        )}
                      </div>
                      <p className="text-[11px] text-[var(--admin-text-medium)] mt-1.5 leading-relaxed">
                        {info.description}
                      </p>
                      <p className="text-[10px] font-mono text-[var(--admin-text-low)] mt-1">
                        Scope: {info.scope}
                      </p>
                    </button>
                  );
                })}
              </div>

              {pendingRole !== roleModalUser.systemRole && (
                <div className="p-2.5 rounded-md bg-amber-500/10 border border-amber-500/25 flex items-start gap-2 text-[11px] text-amber-300">
                  <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                  <span>
                    Changing role from <strong className="font-mono">{roleModalUser.systemRole}</strong> to{" "}
                    <strong className="font-mono">{pendingRole}</strong> will invalidate their refresh session and record an audit log entry.
                  </span>
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-[var(--admin-border-subtle)] bg-[var(--admin-surface-base)]/40">
              <button
                type="button"
                onClick={() => setRoleModalUser(null)}
                className="h-8 px-3 text-xs rounded-md text-[var(--admin-text-medium)] hover:bg-[var(--admin-surface-overlay)] border border-[var(--admin-border-subtle)] transition-colors duration-150 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isUpdating || pendingRole === roleModalUser.systemRole}
                onClick={handleSaveRole}
                className="h-8 px-3.5 text-xs font-semibold rounded-md bg-[var(--admin-accent-primary)] text-black hover:opacity-90 transition-colors duration-150 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {isUpdating ? "Updating..." : `Apply ${pendingRole}`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 6. Suspend / Activate Confirmation Modal */}
      {suspendModalUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70">
          <div className="w-full max-w-md rounded-lg bg-[var(--admin-surface-raised)] border border-[var(--admin-border-strong)] overflow-hidden">
            <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--admin-border-subtle)]">
              <div className="flex items-center gap-2 text-sm font-semibold text-[var(--admin-text-high)]">
                <Ban
                  size={15}
                  className={suspendModalUser.isSuspended ? "text-emerald-400" : "text-rose-400"}
                />
                <span>
                  {suspendModalUser.isSuspended ? "Activate Account" : "Suspend Account"}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setSuspendModalUser(null)}
                className="p-1 rounded-md text-[var(--admin-text-muted)] hover:text-[var(--admin-text-high)] hover:bg-[var(--admin-surface-overlay)] cursor-pointer"
              >
                <X size={14} />
              </button>
            </div>

            <div className="p-4 space-y-3">
              <p className="text-xs text-[var(--admin-text-medium)] leading-relaxed">
                {suspendModalUser.isSuspended ? (
                  <>
                    Restore access for{" "}
                    <span className="font-mono text-[var(--admin-text-high)]">
                      {suspendModalUser.email}
                    </span>
                    ? They will be able to sign in again immediately.
                  </>
                ) : (
                  <>
                    Immediately suspend{" "}
                    <span className="font-mono text-[var(--admin-text-high)]">
                      {suspendModalUser.email}
                    </span>
                    ? Active sessions will be revoked and login blocked.
                  </>
                )}
              </p>

              <div className="space-y-1">
                <label className="text-[11px] font-mono uppercase tracking-wider text-[var(--admin-text-low)]">
                  Audit Reason (Optional)
                </label>
                <input
                  type="text"
                  value={suspendReason}
                  onChange={(e) => setSuspendReason(e.target.value)}
                  placeholder={
                    suspendModalUser.isSuspended
                      ? "e.g., Reviewed and cleared"
                      : "e.g., Policy violation or temporary lock"
                  }
                  className="w-full h-8 px-2.5 text-xs rounded-md bg-[var(--admin-surface-base)] border border-[var(--admin-border-strong)] text-[var(--admin-text-high)] focus:outline-none focus:border-[var(--admin-accent-primary)]"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-[var(--admin-border-subtle)] bg-[var(--admin-surface-base)]/40">
              <button
                type="button"
                onClick={() => setSuspendModalUser(null)}
                className="h-8 px-3 text-xs rounded-md text-[var(--admin-text-medium)] hover:bg-[var(--admin-surface-overlay)] border border-[var(--admin-border-subtle)] transition-colors duration-150 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isUpdating}
                onClick={handleConfirmSuspend}
                className={`h-8 px-3.5 text-xs font-semibold rounded-md transition-colors duration-150 cursor-pointer disabled:opacity-40 ${
                  suspendModalUser.isSuspended
                    ? "bg-emerald-500 text-black hover:bg-emerald-400"
                    : "bg-rose-500 text-white hover:bg-rose-400"
                }`}
              >
                {isUpdating
                  ? "Saving..."
                  : suspendModalUser.isSuspended
                    ? "Confirm Activate"
                    : "Confirm Suspend"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 7. Reset Quota Modal */}
      {quotaModalUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70">
          <div className="w-full max-w-sm rounded-lg bg-[var(--admin-surface-raised)] border border-[var(--admin-border-strong)] overflow-hidden">
            <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--admin-border-subtle)]">
              <div className="flex items-center gap-2 text-sm font-semibold text-[var(--admin-text-high)]">
                <RotateCcw size={15} className="text-[var(--admin-accent-telemetry)]" />
                <span>Reset Quota &amp; Credit Tokens</span>
              </div>
              <button
                type="button"
                onClick={() => setQuotaModalUser(null)}
                className="p-1 rounded-md text-[var(--admin-text-muted)] hover:text-[var(--admin-text-high)] hover:bg-[var(--admin-surface-overlay)] cursor-pointer"
              >
                <X size={14} />
              </button>
            </div>

            <div className="p-4 space-y-3">
              <p className="text-xs text-[var(--admin-text-medium)]">
                Reset daily request counter and credit extra tokens to{" "}
                <span className="font-mono text-[var(--admin-text-high)]">
                  {quotaModalUser.email}
                </span>
                .
              </p>

              <div className="space-y-1">
                <label className="text-[11px] font-mono uppercase tracking-wider text-[var(--admin-text-low)]">
                  Extra Tokens Credit
                </label>
                <input
                  type="number"
                  min={0}
                  step={1000}
                  value={extraTokens}
                  onChange={(e) => setExtraTokens(e.target.value)}
                  className="w-full h-8 px-2.5 text-xs font-mono tabular-nums rounded-md bg-[var(--admin-surface-base)] border border-[var(--admin-border-strong)] text-[var(--admin-text-high)] focus:outline-none focus:border-[var(--admin-accent-primary)]"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-[var(--admin-border-subtle)] bg-[var(--admin-surface-base)]/40">
              <button
                type="button"
                onClick={() => setQuotaModalUser(null)}
                className="h-8 px-3 text-xs rounded-md text-[var(--admin-text-medium)] hover:bg-[var(--admin-surface-overlay)] border border-[var(--admin-border-subtle)] transition-colors duration-150 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isUpdating}
                onClick={handleResetQuota}
                className="h-8 px-3.5 text-xs font-semibold rounded-md bg-[var(--admin-accent-primary)] text-black hover:opacity-90 transition-colors duration-150 cursor-pointer disabled:opacity-40"
              >
                {isUpdating ? "Applying..." : "Apply Credit"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

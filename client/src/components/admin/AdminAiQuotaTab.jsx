import { useCallback, useEffect, useRef, useState } from "react";
import { io } from "socket.io-client";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronLeft,
  ChevronRight,
  Coins,
  KeyRound,
  RefreshCw,
  RotateCcw,
  Search,
  UserX,
} from "lucide-react";
import {
  SOCKET_URL,
  attachSocketAuthRecovery,
  socketAuth,
} from "../../lib/authSession.js";
import {
  getAdminUserAiUsageApi,
  resetUserAiUsageApi,
  updateDefaultDailyAiQuotaApi,
} from "../../services/admin.service";
import {
  getAiQuotasApi,
  resetAiQuotasApi,
  updateAiQuotaLimitApi,
} from "../../services/aiQuotaSettings.service";
import ConfirmDialog from "../common/ConfirmDialog";
import { Skeleton } from "../common/Skeleton";
import { useToast } from "../dashboard/ToastContext";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../ui/card";
import { Input } from "../ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../ui/table";
import { ProgressCircle } from "../ui/tremor";
import GrantAiTokensModal from "./GrantAiTokensModal";
import {
  DEFAULT_ADMIN_PAGE_SIZE,
  QUOTA_LIMIT_MAX,
  QUOTA_LIMIT_MIN,
  clampPagination,
  formatNumber,
  formatTimestamp,
  getChannelKeyModeMeta,
  getChannelStatusMeta,
  getSystemRoleBadgeVariant,
  reconcileQuotaDrafts,
  validateQuotaLimitInput,
} from "./adminWorkspace.utils";

function QuotaGridSkeleton() {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4" aria-label="Loading Gemini channel quotas">
      {Array.from({ length: 4 }).map((_, idx) => (
        <div
          key={idx}
          className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-5 space-y-4"
        >
          <div className="flex items-center justify-between">
            <Skeleton className="h-4 w-40" />
            <Skeleton className="h-5 w-16" />
          </div>
          <Skeleton className="h-14 w-full" />
          <div className="flex items-center gap-2">
            <Skeleton className="h-9 flex-1" />
            <Skeleton className="h-9 w-20" />
            <Skeleton className="h-9 w-20" />
          </div>
        </div>
      ))}
    </div>
  );
}

export default function AdminAiQuotaTab() {
  const { showToast } = useToast();

  // Gemini channel quotas state
  const [quotaData, setQuotaData] = useState(null);
  const [quotaLoading, setQuotaLoading] = useState(true);
  const [quotaRefreshing, setQuotaRefreshing] = useState(false);
  const [quotaError, setQuotaError] = useState(null);
  const [draftState, setDraftState] = useState({ drafts: {}, serverLimits: {} });
  const [draftErrors, setDraftErrors] = useState({});
  const [savingChannelId, setSavingChannelId] = useState(null);

  // Per-user daily AI usage state
  const [usageSearchInput, setUsageSearchInput] = useState("");
  const [debouncedUsageSearch, setDebouncedUsageSearch] = useState("");
  const [usagePage, setUsagePage] = useState(1);
  const [usageData, setUsageData] = useState(null);
  const [usageLoading, setUsageLoading] = useState(true);
  const [usageRefreshing, setUsageRefreshing] = useState(false);
  const [usageError, setUsageError] = useState(null);

  // Confirmation modal state
  const [confirmState, setConfirmState] = useState(null);
  const [mutating, setMutating] = useState(false);
  const [grantModalState, setGrantModalState] = useState(null);
  const [defaultLimitDraft, setDefaultLimitDraft] = useState("");
  const [savingDefaultLimit, setSavingDefaultLimit] = useState(false);

  const isMountedRef = useRef(true);
  const quotaSyncSeqRef = useRef(0);
  const quotaHttpSeqRef = useRef(0);
  const usageReqSeqRef = useRef(0);
  const lastDebouncedUsageSearchRef = useRef("");

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const applyQuotaSnapshot = useCallback((snapshot) => {
    if (!snapshot) return;
    quotaSyncSeqRef.current += 1;
    setQuotaData(snapshot);
    setQuotaError(null);
    setQuotaLoading(false);
    setDraftState((prev) =>
      reconcileQuotaDrafts(prev.drafts, prev.serverLimits, snapshot.channels || []),
    );
  }, []);

  // Initial quota fetch
  useEffect(() => {
    let alive = true;
    const httpSeq = ++quotaHttpSeqRef.current;
    const syncSeq = ++quotaSyncSeqRef.current;

    (async () => {
      try {
        const snapshot = await getAiQuotasApi();
        if (!alive || syncSeq !== quotaSyncSeqRef.current) return;
        applyQuotaSnapshot(snapshot);
      } catch (err) {
        console.error("[AdminAiQuotaTab] Failed to load AI quotas:", err);
        if (!alive || syncSeq !== quotaSyncSeqRef.current) return;
        setQuotaError(err.message || "Failed to load Gemini channel quotas.");
      } finally {
        if (alive && httpSeq === quotaHttpSeqRef.current) {
          setQuotaLoading(false);
          setQuotaRefreshing(false);
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [applyQuotaSnapshot]);

  // Live Socket.IO sync for ai_quotas:updated
  useEffect(() => {
    let alive = true;
    const socket = io(SOCKET_URL, {
      auth: socketAuth,
      transports: ["websocket", "polling"],
      reconnectionAttempts: 10,
      reconnectionDelay: 1000,
    });
    attachSocketAuthRecovery(socket);

    const handleQuotaUpdate = (snapshot) => {
      if (!alive || !snapshot) return;
      applyQuotaSnapshot(snapshot);
    };

    socket.on("ai_quotas:updated", handleQuotaUpdate);

    return () => {
      alive = false;
      socket.off("ai_quotas:updated", handleQuotaUpdate);
      socket.disconnect();
    };
  }, [applyQuotaSnapshot]);

  // Debounced per-user search (reset usagePage in timeout callback to avoid intermediate page=1 fetch)
  useEffect(() => {
    const trimmed = usageSearchInput.trim();
    if (trimmed === lastDebouncedUsageSearchRef.current) {
      return undefined;
    }
    const timer = setTimeout(() => {
      lastDebouncedUsageSearchRef.current = trimmed;
      setDebouncedUsageSearch(trimmed);
      setUsagePage(1);
    }, 250);
    return () => clearTimeout(timer);
  }, [usageSearchInput]);

  // Per-user daily AI usage fetch
  useEffect(() => {
    let alive = true;
    const seq = ++usageReqSeqRef.current;

    (async () => {
      try {
        const result = await getAdminUserAiUsageApi({
          search: debouncedUsageSearch,
          page: usagePage,
          limit: DEFAULT_ADMIN_PAGE_SIZE,
        });
        if (!alive || seq !== usageReqSeqRef.current) return;
        setUsageData(result);
        setUsageError(null);
        if (result?.dailyLimit != null) {
          setDefaultLimitDraft((prev) => (prev === "" ? String(result.dailyLimit) : prev));
        }
        const nextUsers = Array.isArray(result?.users) ? result.users : [];
        const rawTotalPages = Number(result?.pagination?.totalPages);
        if (nextUsers.length === 0 && Number.isFinite(rawTotalPages) && rawTotalPages >= 0) {
          const targetPage = Math.max(1, rawTotalPages);
          if (usagePage > targetPage) {
            setUsagePage(targetPage);
          }
        }
      } catch (err) {
        console.error("[AdminAiQuotaTab] Failed to load user AI usage:", err);
        if (!alive || seq !== usageReqSeqRef.current) return;
        setUsageError(err.message || "Failed to load per-user AI usage.");
      } finally {
        if (alive && seq === usageReqSeqRef.current) {
          setUsageLoading(false);
          setUsageRefreshing(false);
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [debouncedUsageSearch, usagePage]);

  const reloadQuotas = useCallback(async () => {
    const httpSeq = ++quotaHttpSeqRef.current;
    const syncSeq = ++quotaSyncSeqRef.current;
    setQuotaRefreshing(true);
    try {
      const snapshot = await getAiQuotasApi();
      if (!isMountedRef.current || syncSeq !== quotaSyncSeqRef.current) return;
      applyQuotaSnapshot(snapshot);
    } catch (err) {
      console.error("[AdminAiQuotaTab] Quota refresh failed:", err);
      if (!isMountedRef.current || syncSeq !== quotaSyncSeqRef.current) return;
      const message = err.message || "Failed to refresh AI quotas.";
      setQuotaError(message);
      showToast({
        type: "error",
        title: "Refresh Failed",
        message,
      });
    } finally {
      if (isMountedRef.current && httpSeq === quotaHttpSeqRef.current) {
        setQuotaRefreshing(false);
      }
    }
  }, [applyQuotaSnapshot, showToast]);

  const reloadUserUsage = useCallback(async () => {
    const seq = ++usageReqSeqRef.current;
    setUsageRefreshing(true);
    try {
      const result = await getAdminUserAiUsageApi({
        search: debouncedUsageSearch,
        page: usagePage,
        limit: DEFAULT_ADMIN_PAGE_SIZE,
      });
      if (!isMountedRef.current || seq !== usageReqSeqRef.current) return;
      setUsageData(result);
      setUsageError(null);
      setUsageLoading(false);
      const nextUsers = Array.isArray(result?.users) ? result.users : [];
      const rawTotalPages = Number(result?.pagination?.totalPages);
      if (nextUsers.length === 0 && Number.isFinite(rawTotalPages) && rawTotalPages >= 0) {
        const targetPage = Math.max(1, rawTotalPages);
        if (usagePage > targetPage) {
          setUsagePage(targetPage);
        }
      }
    } catch (err) {
      console.error("[AdminAiQuotaTab] User AI usage refresh failed:", err);
      if (!isMountedRef.current || seq !== usageReqSeqRef.current) return;
      const message = err.message || "Failed to refresh user AI usage.";
      setUsageError(message);
      showToast({
        type: "error",
        title: "Refresh Failed",
        message,
      });
    } finally {
      if (isMountedRef.current && seq === usageReqSeqRef.current) {
        setUsageRefreshing(false);
      }
    }
  }, [debouncedUsageSearch, usagePage, showToast]);

  const handleDraftChange = (channelId, value) => {
    setDraftState((prev) => ({
      ...prev,
      drafts: { ...prev.drafts, [channelId]: value },
    }));
    setDraftErrors((prev) => {
      if (!prev[channelId]) return prev;
      const next = { ...prev };
      delete next[channelId];
      return next;
    });
  };

  const handleSaveChannelLimit = async (channel) => {
    const channelId = channel.channelId;
    const rawValue = draftState.drafts[channelId] ?? String(channel.quotaLimit ?? "");
    const validation = validateQuotaLimitInput(rawValue);

    if (!validation.valid) {
      setDraftErrors((prev) => ({ ...prev, [channelId]: validation.error }));
      showToast({
        type: "error",
        title: "Invalid Quota Limit",
        message: validation.error,
      });
      return;
    }

    setSavingChannelId(channelId);
    try {
      const updated = await updateAiQuotaLimitApi(channelId, validation.value);
      applyQuotaSnapshot(updated);
      setDraftErrors((prev) => {
        if (!prev[channelId]) return prev;
        const next = { ...prev };
        delete next[channelId];
        return next;
      });
      showToast({
        type: "success",
        title: "Quota Limit Saved",
        message: `${channel.label} limit updated to ${formatNumber(validation.value)} tokens.`,
      });
    } catch (err) {
      console.error("[AdminAiQuotaTab] Failed to update channel limit:", err);
      showToast({
        type: "error",
        title: err.status === 403 ? "Admin Access Required" : "Update Failed",
        message: err.message || "Failed to update channel quota limit.",
      });
    } finally {
      setSavingChannelId(null);
    }
  };

  const handleConfirmModal = async () => {
    if (!confirmState || mutating) return;
    setMutating(true);

    try {
      if (confirmState.type === "reset-all") {
        const updated = await resetAiQuotasApi();
        applyQuotaSnapshot(updated);
        showToast({
          type: "success",
          title: "Quotas Reset",
          message: "All Gemini channel quota counters have been reset to 0.",
        });
      } else if (confirmState.type === "reset-channel") {
        const ch = confirmState.channel;
        const updated = await resetAiQuotasApi(ch.channelId);
        applyQuotaSnapshot(updated);
        showToast({
          type: "success",
          title: "Channel Quota Reset",
          message: `Usage counters for ${ch.label} have been reset to 0.`,
        });
      } else if (confirmState.type === "reset-user") {
        const targetUser = confirmState.user;
        await resetUserAiUsageApi(targetUser.id);
        setUsageData((prev) => {
          if (!prev || !Array.isArray(prev.users)) return prev;
          return {
            ...prev,
            users: prev.users.map((row) =>
              row.id === targetUser.id
                ? {
                    ...row,
                    aiUsageCount: 0,
                    effectiveUsedToday: 0,
                    aiUsageDate: null,
                  }
                : row,
            ),
          };
        });
        showToast({
          type: "success",
          title: "User Quota Reset",
          message: `Daily AI usage counter reset for ${targetUser.email}.`,
        });
        await reloadUserUsage();
      }
      setConfirmState(null);
    } catch (err) {
      console.error("[AdminAiQuotaTab] Reset action failed:", err);
      showToast({
        type: "error",
        title: err.status === 403 ? "Admin Access Required" : "Reset Failed",
        message: err.message || "Failed to reset quota counters.",
      });
    } finally {
      setMutating(false);
    }
  };

  const handleSaveDefaultDailyLimit = async () => {
    const parsed = Number(String(defaultLimitDraft).trim());
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100_000) {
      showToast({
        type: "error",
        title: "Invalid Default Limit",
        message: "Default daily limit must be a whole number between 1 and 100,000.",
      });
      return;
    }
    setSavingDefaultLimit(true);
    try {
      const updated = await updateDefaultDailyAiQuotaApi(parsed);
      setDefaultLimitDraft(String(updated?.dailyLimit ?? parsed));
      showToast({
        type: "success",
        title: "Default Daily Limit Updated",
        message: `Global default daily limit is now ${formatNumber(updated?.dailyLimit ?? parsed)} requests/day.`,
      });
      await reloadUserUsage();
    } catch (err) {
      console.error("[AdminAiQuotaTab] Failed to update default daily limit:", err);
      showToast({
        type: "error",
        title: "Update Failed",
        message: err.message || "Failed to update default daily limit.",
      });
    } finally {
      setSavingDefaultLimit(false);
    }
  };

  const summary = quotaData?.summary || {};
  const channels = Array.isArray(quotaData?.channels) ? quotaData.channels : [];
  const usageUsers = Array.isArray(usageData?.users) ? usageData.users : [];
  const usagePagination = clampPagination(usageData?.pagination);
  const showEmptyUsagePagination =
    usageUsers.length === 0 &&
    (usagePagination.total > 0 || usagePagination.totalPages > 1 || usagePage > 1);

  const getDialogProps = () => {
    if (!confirmState) return null;
    if (confirmState.type === "reset-all") {
      return {
        title: "Reset All Channel Quotas",
        message:
          "Reset daily token usage counters across all Gemini channels back to 0?",
        confirmText: "Reset All",
        variant: "danger",
        icon: RotateCcw,
      };
    }
    if (confirmState.type === "reset-channel") {
      return {
        title: "Reset Channel Quota",
        message: `Reset daily token usage counters for ${confirmState.channel.label} (${confirmState.channel.channelId}) back to 0?`,
        confirmText: "Reset Channel",
        variant: "danger",
        icon: RotateCcw,
      };
    }
    return {
      title: "Reset User Daily AI Usage",
      message: `Reset today's AI request counter for ${confirmState.user.email} back to 0?`,
      confirmText: "Reset User Quota",
      variant: "warning",
      icon: UserX,
    };
  };

  const dialogProps = getDialogProps();

  return (
    <div className="space-y-8">
      <section className="space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold tracking-tight text-[var(--color-text)]">
              Gemini Channel Quotas
            </h2>
            <p className="text-sm text-[var(--color-text-muted)]">
              Adjust daily token ceilings per Gemini channel and reset pool counters in real time.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={reloadQuotas}
              loading={quotaRefreshing}
              data-testid="admin-quota-refresh"
            >
              {!quotaRefreshing && <RefreshCw className="w-3.5 h-3.5" />}
              <span>Refresh</span>
            </Button>

            <Button
              variant="destructive"
              size="sm"
              onClick={() => setConfirmState({ type: "reset-all" })}
              disabled={quotaLoading}
              data-testid="admin-quota-reset-all"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Reset All</span>
            </Button>
          </div>
        </div>

        {quotaData && (
          <Card className="py-4 gap-3">
            <CardContent className="flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 flex-1">
                <div>
                  <div className="text-xs text-[var(--color-text-muted)]">Pool Used</div>
                  <div className="text-sm font-semibold font-mono tabular-nums text-[var(--color-text)]">
                    {formatNumber(summary.totalEffectiveUsedTokens)}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-[var(--color-text-muted)]">Total Pool Limit</div>
                  <div className="text-sm font-semibold font-mono tabular-nums text-[var(--color-text)]">
                    {formatNumber(summary.totalQuotaPool)}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-[var(--color-text-muted)]">Requests Today</div>
                  <div className="text-sm font-semibold font-mono tabular-nums text-[var(--color-text)]">
                    {formatNumber(summary.totalRequests)}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-[var(--color-text-muted)]">Next Reset</div>
                  <div className="text-xs font-mono tabular-nums text-[var(--color-text-secondary)] mt-0.5">
                    {formatTimestamp(summary.nextResetAt)}
                  </div>
                </div>
              </div>

              {summary.hasFallbackWarning && (
                <Badge variant="warning" className="shrink-0">
                  <AlertTriangle className="w-3.5 h-3.5" />
                  <span>
                    {formatNumber(summary.fallbackChannelsCount)} fallback channel
                    {summary.fallbackChannelsCount === 1 ? "" : "s"}
                  </span>
                </Badge>
              )}
            </CardContent>
          </Card>
        )}

        {quotaError && (
          <div
            role="alert"
            className="rounded-lg border border-rose-500/20 bg-rose-500/10 px-4 py-3 flex items-center justify-between gap-4 text-sm text-rose-400"
          >
            <div className="flex items-center gap-2 min-w-0">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span className="truncate">{quotaError}</span>
            </div>
            <Button variant="outline" size="sm" onClick={reloadQuotas} loading={quotaRefreshing}>
              Retry
            </Button>
          </div>
        )}

        {quotaLoading && !quotaData ? (
          <QuotaGridSkeleton />
        ) : channels.length === 0 ? (
          <div className="rounded-lg border border-dashed border-[var(--color-border)] bg-[var(--color-surface)] p-8 text-center text-sm text-[var(--color-text-muted)]">
            No Gemini channels configured.
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {channels.map((ch) => {
              const statusMeta = getChannelStatusMeta(ch.status);
              const keyModeMeta = getChannelKeyModeMeta(ch.keyMode);
              const draftValue =
                draftState.drafts[ch.channelId] ?? String(ch.quotaLimit ?? "");
              const draftErr = draftErrors[ch.channelId];
              const isSaving = savingChannelId === ch.channelId;

              return (
                <Card
                  key={ch.channelId}
                  data-testid={`admin-quota-channel-${ch.channelId}`}
                  className="py-5 gap-4"
                >
                  <CardHeader>
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <CardTitle>{ch.label}</CardTitle>
                          <Badge variant="outline" className="font-mono text-[11px]">
                            {ch.channelId}
                          </Badge>
                        </div>
                        <CardDescription className="text-xs">
                          {ch.description}
                        </CardDescription>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <Badge variant={keyModeMeta.variant}>{keyModeMeta.label}</Badge>
                        <Badge variant={statusMeta.variant}>{statusMeta.label}</Badge>
                      </div>
                    </div>
                  </CardHeader>

                  <CardContent className="space-y-4">
                    <div className="flex items-center gap-4 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] p-3.5">
                      <ProgressCircle
                        value={Number(ch.usagePercent) || 0}
                        max={100}
                        radius={28}
                        strokeWidth={5}
                        color={statusMeta.circleColor}
                      >
                        <span className="text-[11px] font-mono font-semibold tabular-nums text-[var(--color-text)]">
                          {Math.round(Number(ch.usagePercent) || 0)}%
                        </span>
                      </ProgressCircle>

                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-baseline justify-between gap-2 text-xs">
                          <span className="text-[var(--color-text-muted)]">
                            Effective Usage
                          </span>
                          <span className="font-mono font-semibold tabular-nums text-[var(--color-text)]">
                            {formatNumber(ch.effectiveUsedTokens)} /{" "}
                            {formatNumber(ch.quotaLimit)}
                          </span>
                        </div>

                        <div className="flex items-baseline justify-between gap-2 text-xs">
                          <span className="text-[var(--color-text-muted)]">
                            Remaining
                          </span>
                          <span className="font-mono tabular-nums text-[var(--color-text-secondary)]">
                            {formatNumber(ch.remainingTokens)} tokens
                          </span>
                        </div>

                        <div className="flex items-baseline justify-between gap-2 text-xs">
                          <span className="text-[var(--color-text-muted)]">
                            Channel Calls
                          </span>
                          <span className="font-mono tabular-nums text-[var(--color-text-secondary)]">
                            {formatNumber(ch.channelUsedTokens?.requestCount)} requests
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--color-text-muted)]">
                      <span className="inline-flex items-center gap-1.5 font-mono">
                        <KeyRound className="w-3.5 h-3.5 shrink-0" />
                        <span>{ch.maskedKey || "Not set"}</span>
                      </span>
                      {Array.isArray(ch.sharedWithChannels) &&
                        ch.sharedWithChannels.length > 0 && (
                          <span className="font-mono">
                            Shared with: {ch.sharedWithChannels.join(", ")}
                          </span>
                        )}
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex items-center gap-2">
                        <Input
                          type="number"
                          min={QUOTA_LIMIT_MIN}
                          max={QUOTA_LIMIT_MAX}
                          step={1000}
                          value={draftValue}
                          onChange={(event) =>
                            handleDraftChange(ch.channelId, event.target.value)
                          }
                          aria-label={`Daily token limit for ${ch.label}`}
                          data-testid={`admin-quota-limit-input-${ch.channelId}`}
                          className="font-mono tabular-nums"
                        />
                        <Button
                          size="sm"
                          variant="default"
                          loading={isSaving}
                          onClick={() => handleSaveChannelLimit(ch)}
                          data-testid={`admin-quota-save-${ch.channelId}`}
                        >
                          {!isSaving && <Check className="w-3.5 h-3.5" />}
                          <span>Save</span>
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={mutating || isSaving}
                          onClick={() =>
                            setConfirmState({ type: "reset-channel", channel: ch })
                          }
                          data-testid={`admin-quota-reset-${ch.channelId}`}
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          <span>Reset</span>
                        </Button>
                      </div>

                      {draftErr && (
                        <p className="text-xs text-rose-400">{draftErr}</p>
                      )}
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}
      </section>

      <section className="space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold tracking-tight text-[var(--color-text)]">
              Per-User Daily AI Usage &amp; Token Allocation
            </h2>
            <p className="text-sm text-[var(--color-text-muted)]">
              Monitor individual daily request quotas, allocate AI token budgets, and reset daily counters.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <div className="inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 py-1">
              <span className="text-[var(--color-text-muted)]">Default Daily Limit</span>
              <Input
                type="number"
                min={1}
                max={100000}
                value={defaultLimitDraft}
                onChange={(e) => setDefaultLimitDraft(e.target.value)}
                aria-label="Global default daily request limit"
                data-testid="admin-default-daily-limit-input"
                className="h-7 w-20 px-2 text-xs font-mono tabular-nums"
              />
              <Button
                size="sm"
                variant="outline"
                loading={savingDefaultLimit}
                onClick={handleSaveDefaultDailyLimit}
                data-testid="admin-default-daily-limit-save"
                className="h-7 px-2 text-xs"
              >
                Save
              </Button>
            </div>
            {usageData?.tokenSummary && (
              <div className="inline-flex items-center gap-2 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1.5">
                <span className="text-[var(--color-text-muted)]">User Pool</span>
                <span className="font-mono font-semibold tabular-nums text-[var(--color-text)]">
                  {formatNumber(usageData.tokenSummary.totalAllocatedTokens)} tok
                </span>
              </div>
            )}
            {usageData?.usageDate && (
              <div className="inline-flex items-center gap-2 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1.5">
                <span className="text-[var(--color-text-muted)]">Quota Date</span>
                <span className="font-mono tabular-nums text-[var(--color-text-secondary)]">
                  {usageData.usageDate}
                </span>
              </div>
            )}
          </div>
        </div>

        <Card className="py-4 gap-4">
          <CardContent className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
            <div className="relative flex-1 min-w-0">
              <Search
                className="w-4 h-4 text-[var(--color-text-muted)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <Input
                type="search"
                value={usageSearchInput}
                onChange={(event) => {
                  setUsageSearchInput(event.target.value);
                }}
                placeholder="Search users by name or email..."
                aria-label="Search per-user AI usage"
                data-testid="admin-ai-usage-search"
                className="pl-9"
              />
            </div>

            <Button
              variant="secondary"
              size="sm"
              onClick={reloadUserUsage}
              loading={usageRefreshing}
              data-testid="admin-ai-usage-refresh"
            >
              {!usageRefreshing && <RefreshCw className="w-3.5 h-3.5" />}
              <span>Refresh</span>
            </Button>
          </CardContent>
        </Card>

        {usageError && (
          <div
            role="alert"
            className="rounded-lg border border-rose-500/20 bg-rose-500/10 px-4 py-3 flex items-center justify-between gap-4 text-sm text-rose-400"
          >
            <div className="flex items-center gap-2 min-w-0">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span className="truncate">{usageError}</span>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={reloadUserUsage}
              loading={usageRefreshing}
            >
              Retry
            </Button>
          </div>
        )}

        {usageLoading && !usageData ? (
          <div
            className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4 space-y-3"
            aria-label="Loading user AI usage"
          >
            {Array.from({ length: 5 }).map((_, idx) => (
              <Skeleton key={idx} className="h-10 w-full" />
            ))}
          </div>
        ) : usageUsers.length === 0 ? (
          <div className="space-y-3">
            <div className="rounded-lg border border-dashed border-[var(--color-border)] bg-[var(--color-surface)] p-10 text-center space-y-2">
              <p className="text-sm font-medium text-[var(--color-text)]">
                No matching users found
              </p>
              <p className="text-xs text-[var(--color-text-muted)]">
                Adjust your search filter to inspect per-user daily AI consumption.
              </p>
            </div>
            {showEmptyUsagePagination && (
              <Card className="py-0 gap-0 overflow-hidden">
                <div className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-[var(--color-text-muted)]">
                  <span className="font-mono tabular-nums">
                    Showing {formatNumber(usageUsers.length)} of{" "}
                    {formatNumber(usagePagination.total)} accounts
                  </span>

                  <div className="flex items-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!usagePagination.canPrev || usageRefreshing}
                      onClick={() => setUsagePage((p) => Math.max(1, p - 1))}
                    >
                      <ChevronLeft className="w-3.5 h-3.5" />
                      <span>Prev</span>
                    </Button>
                    <span className="px-2 font-mono tabular-nums text-[var(--color-text-secondary)]">
                      Page {formatNumber(usagePagination.page)} of{" "}
                      {formatNumber(usagePagination.displayTotalPages)}
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!usagePagination.canNext || usageRefreshing}
                      onClick={() => setUsagePage((p) => p + 1)}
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
            <Table data-testid="admin-ai-usage-table">
              <TableHeader>
                <TableRow>
                  <TableHead>User</TableHead>
                  <TableHead>Role</TableHead>
                  <TableHead className="text-right">Used Today</TableHead>
                  <TableHead className="text-right">Token Allocation</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {usageUsers.map((u) => {
                  const effectiveDaily = u.effectiveDailyLimit ?? usageData?.dailyLimit ?? 50;
                  const tokenLimit = Number(u.aiTokenQuotaLimit ?? 100_000);
                  const tokenUsed = Number(u.aiTokenUsage || 0);
                  const remaining = Math.max(0, tokenLimit - tokenUsed);
                  const usedPct =
                    tokenLimit > 0 ? Math.min(100, Math.round((tokenUsed / tokenLimit) * 100)) : 0;

                  return (
                    <TableRow key={u.id} data-testid={`admin-ai-usage-row-${u.id}`}>
                      <TableCell>
                        <div className="font-medium text-[var(--color-text)] truncate max-w-[200px]">
                          {u.name || "Unnamed User"}
                        </div>
                        <div className="text-xs font-mono text-[var(--color-text-muted)] truncate max-w-[260px]">
                          {u.email}
                        </div>
                      </TableCell>

                      <TableCell>
                        <Badge
                          variant={getSystemRoleBadgeVariant(u.systemRole)}
                          className="font-mono"
                        >
                          {u.systemRole}
                        </Badge>
                      </TableCell>

                      <TableCell className="text-right font-mono tabular-nums text-xs">
                        <div className="inline-flex flex-col items-end gap-1">
                          <button
                            type="button"
                            onClick={() =>
                              setGrantModalState({ user: u, initialMode: "SET" })
                            }
                            className="inline-flex items-center gap-1 hover:text-[var(--color-primary)] transition-colors cursor-pointer"
                            title="Click to edit daily limit"
                          >
                            <span className="font-semibold text-[var(--color-text)]">
                              {formatNumber(u.effectiveUsedToday)}
                            </span>
                            <span className="text-[var(--color-text-muted)]">
                              / {formatNumber(effectiveDaily)}
                            </span>
                          </button>
                          {u.aiDailyQuotaLimit != null && (
                            <span className="text-[10px] text-[var(--color-primary)]">
                              Custom limit
                            </span>
                          )}
                        </div>
                      </TableCell>

                      <TableCell className="text-right font-mono tabular-nums text-xs">
                        <div className="inline-flex flex-col items-end gap-1 min-w-[150px]">
                          <div>
                            <span className="font-semibold text-[var(--color-text)]">
                              {formatNumber(tokenUsed)}
                            </span>
                            <span className="text-[var(--color-text-muted)]">
                              {" "}
                              / {formatNumber(tokenLimit)}
                            </span>
                          </div>
                          <div className="w-36 h-1.5 rounded-full bg-[var(--color-surface-muted)] overflow-hidden">
                            <div
                              className={`h-full ${usedPct >= 85 ? "bg-amber-400" : "bg-[var(--color-primary)]"}`}
                              style={{ width: `${usedPct}%` }}
                            />
                          </div>
                          <span className="text-[11px] text-emerald-500">
                            {formatNumber(remaining)} remaining
                          </span>
                        </div>
                      </TableCell>

                      <TableCell className="text-right">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <Button
                            size="sm"
                            variant="default"
                            disabled={mutating}
                            onClick={() =>
                              setGrantModalState({ user: u, initialMode: "ADD" })
                            }
                            data-testid={`admin-ai-usage-grant-${u.id}`}
                          >
                            <Coins className="w-3.5 h-3.5" />
                            <span>Grant Tokens</span>
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={mutating}
                            onClick={() =>
                              setConfirmState({ type: "reset-user", user: u })
                            }
                            data-testid={`admin-ai-usage-reset-${u.id}`}
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                            <span>Reset</span>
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
                Showing {formatNumber(usageUsers.length)} of{" "}
                {formatNumber(usagePagination.total)} accounts
              </span>

              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!usagePagination.canPrev || usageRefreshing}
                  onClick={() => setUsagePage((p) => Math.max(1, p - 1))}
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                  <span>Prev</span>
                </Button>
                <span className="px-2 font-mono tabular-nums text-[var(--color-text-secondary)]">
                  Page {formatNumber(usagePagination.page)} of{" "}
                  {formatNumber(usagePagination.displayTotalPages)}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!usagePagination.canNext || usageRefreshing}
                  onClick={() => setUsagePage((p) => p + 1)}
                >
                  <span>Next</span>
                  <ChevronRight className="w-3.5 h-3.5" />
                </Button>
              </div>
            </div>
          </Card>
        )}
      </section>

      <GrantAiTokensModal
        user={grantModalState?.user || null}
        initialMode={grantModalState?.initialMode || "ADD"}
        globalDailyLimit={usageData?.dailyLimit ?? 50}
        isOpen={Boolean(grantModalState?.user)}
        onClose={() => setGrantModalState(null)}
        onSuccess={async () => {
          await reloadUserUsage();
        }}
      />

      <ConfirmDialog
        isOpen={Boolean(confirmState)}
        onClose={() => {
          if (!mutating) setConfirmState(null);
        }}
        onConfirm={handleConfirmModal}
        loading={mutating}
        title={dialogProps?.title || ""}
        message={dialogProps?.message || ""}
        confirmText={dialogProps?.confirmText || "Confirm"}
        cancelText="Cancel"
        variant={dialogProps?.variant || "danger"}
        icon={dialogProps?.icon}
      />
    </div>
  );
}

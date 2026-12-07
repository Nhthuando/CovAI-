import { useState } from "react";
import { Coins, SlidersHorizontal, X } from "lucide-react";
import { grantUserAiTokensApi } from "../../services/admin.service";
import { useToast } from "../dashboard/ToastContext";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { formatNumber } from "./adminWorkspace.utils";

const QUICK_GRANT_PRESETS = [25_000, 50_000, 100_000, 500_000];
const DAILY_LIMIT_PRESETS = [100, 500, 1_000];

function GrantAiTokensDialogBody({
  user,
  globalDailyLimit,
  initialMode = "ADD",
  onClose,
  onSuccess,
}) {
  const { showToast } = useToast();
  const [mode, setMode] = useState(initialMode);
  const [grantAmount, setGrantAmount] = useState("50000");
  const [customTokenLimit, setCustomTokenLimit] = useState(
    String(user.aiTokenQuotaLimit ?? 100_000),
  );
  const [customDailyLimit, setCustomDailyLimit] = useState(
    user.aiDailyQuotaLimit != null && user.aiDailyQuotaLimit > 0
      ? String(user.aiDailyQuotaLimit)
      : "",
  );
  const [note, setNote] = useState("");
  const [error, setError] = useState(null);
  const [submitting, setSubmitting] = useState(false);

  const currentLimit = Number(user.aiTokenQuotaLimit ?? 100_000);
  const currentUsed = Number(user.aiTokenUsage || 0);
  const currentRemaining = Math.max(0, currentLimit - currentUsed);

  const previewAddAmount = Number(grantAmount);
  const previewNextLimit =
    mode === "ADD" && Number.isFinite(previewAddAmount) && previewAddAmount > 0
      ? Math.min(100_000_000, currentLimit + Math.floor(previewAddAmount))
      : mode === "SET" && Number.isFinite(Number(customTokenLimit))
        ? Math.min(100_000_000, Math.max(0, Math.floor(Number(customTokenLimit))))
        : currentLimit;

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (submitting) return;
    setError(null);

    let payload;
    if (mode === "ADD") {
      const amount = Number(String(grantAmount).trim());
      if (!Number.isInteger(amount) || amount < 1_000 || amount > 50_000_000) {
        setError("Enter a whole number between 1,000 and 50,000,000 tokens.");
        return;
      }
      payload = {
        mode: "ADD",
        tokenAmount: amount,
        ...(note.trim() ? { note: note.trim() } : {}),
      };
    } else {
      const tokenVal = Number(String(customTokenLimit).trim());
      if (!Number.isInteger(tokenVal) || tokenVal < 0 || tokenVal > 100_000_000) {
        setError("Token limit must be a whole number between 0 and 100,000,000.");
        return;
      }
      let dailyVal = null;
      const trimmedDaily = String(customDailyLimit).trim();
      if (trimmedDaily !== "") {
        const parsedDaily = Number(trimmedDaily);
        if (!Number.isInteger(parsedDaily) || parsedDaily < 1 || parsedDaily > 100_000) {
          setError("Daily request limit must be empty (global default) or between 1 and 100,000.");
          return;
        }
        dailyVal = parsedDaily;
      }
      payload = {
        mode: "SET",
        tokenAmount: tokenVal,
        dailyRequestLimit: dailyVal,
        ...(note.trim() ? { note: note.trim() } : {}),
      };
    }

    setSubmitting(true);
    try {
      const result = await grantUserAiTokensApi(user.id, payload);
      showToast({
        type: "success",
        title: mode === "ADD" ? "AI Tokens Granted" : "User Quota Updated",
        message:
          mode === "ADD"
            ? `Granted +${formatNumber(payload.tokenAmount)} tokens to ${user.email}.`
            : `Updated quota settings for ${user.email}.`,
      });
      if (typeof onSuccess === "function") {
        await onSuccess(result?.user || null);
      }
      onClose();
    } catch (err) {
      console.error("[GrantAiTokensModal] Failed to allocate tokens:", err);
      const message = err.message || "Failed to update user AI token allocation.";
      setError(message);
      showToast({
        type: "error",
        title: "Allocation Failed",
        message,
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="grant-tokens-modal-title"
      data-testid="admin-grant-tokens-modal"
    >
      <div className="w-full max-w-lg rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-text)] shadow-xl overflow-hidden">
        <div className="flex items-start justify-between gap-4 border-b border-[var(--color-border)] px-5 py-4">
          <div className="min-w-0">
            <h3
              id="grant-tokens-modal-title"
              className="text-base font-semibold tracking-tight text-[var(--color-text)]"
            >
              Allocate AI Tokens &amp; Quota
            </h3>
            <p className="text-xs font-mono text-[var(--color-text-muted)] truncate mt-0.5">
              {user.name || "Unnamed User"} · {user.email}
            </p>
          </div>
          <button
            type="button"
            onClick={() => !submitting && onClose()}
            className="rounded-md p-1 text-[var(--color-text-muted)] hover:bg-[var(--color-surface-secondary)] hover:text-[var(--color-text)] transition-colors duration-150"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          <div className="grid grid-cols-3 gap-2.5 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] p-3 text-xs">
            <div>
              <div className="text-[var(--color-text-muted)]">Consumed</div>
              <div className="font-mono font-semibold tabular-nums text-[var(--color-text)] mt-0.5">
                {formatNumber(currentUsed)}
              </div>
            </div>
            <div>
              <div className="text-[var(--color-text-muted)]">Allocated</div>
              <div className="font-mono font-semibold tabular-nums text-[var(--color-text)] mt-0.5">
                {formatNumber(currentLimit)}
              </div>
            </div>
            <div>
              <div className="text-[var(--color-text-muted)]">Remaining</div>
              <div className="font-mono font-semibold tabular-nums text-emerald-500 mt-0.5">
                {formatNumber(currentRemaining)}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2 p-1 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)]">
            <button
              type="button"
              onClick={() => {
                setMode("ADD");
                setError(null);
              }}
              data-testid="admin-grant-mode-add"
              className={`flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors duration-150 cursor-pointer ${
                mode === "ADD"
                  ? "bg-[var(--color-surface)] text-[var(--color-text)] border border-[var(--color-border)]"
                  : "text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
              }`}
            >
              <Coins className="w-3.5 h-3.5" />
              <span>Grant Tokens (+Add)</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setMode("SET");
                setError(null);
              }}
              data-testid="admin-grant-mode-set"
              className={`flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors duration-150 cursor-pointer ${
                mode === "SET"
                  ? "bg-[var(--color-surface)] text-[var(--color-text)] border border-[var(--color-border)]"
                  : "text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span>Set Custom Limits</span>
            </button>
          </div>

          {mode === "ADD" ? (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-[var(--color-text-secondary)]">
                  Quick Presets
                </label>
                <div className="grid grid-cols-4 gap-2">
                  {QUICK_GRANT_PRESETS.map((preset) => (
                    <Button
                      key={preset}
                      type="button"
                      size="sm"
                      variant={String(preset) === String(grantAmount) ? "default" : "outline"}
                      onClick={() => setGrantAmount(String(preset))}
                      data-testid={`admin-grant-preset-${preset}`}
                      className="font-mono tabular-nums"
                    >
                      +{preset >= 1000 ? `${preset / 1000}K` : preset}
                    </Button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="grant-token-amount"
                  className="text-xs font-medium text-[var(--color-text-secondary)]"
                >
                  Tokens to Grant
                </label>
                <Input
                  id="grant-token-amount"
                  type="number"
                  min={1000}
                  max={50000000}
                  step={1000}
                  value={grantAmount}
                  onChange={(e) => setGrantAmount(e.target.value)}
                  data-testid="admin-grant-token-input"
                  className="font-mono tabular-nums"
                />
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <label
                  htmlFor="set-token-limit"
                  className="text-xs font-medium text-[var(--color-text-secondary)]"
                >
                  Total Token Allocation
                </label>
                <Input
                  id="set-token-limit"
                  type="number"
                  min={0}
                  max={100000000}
                  step={1000}
                  value={customTokenLimit}
                  onChange={(e) => setCustomTokenLimit(e.target.value)}
                  data-testid="admin-set-token-limit-input"
                  className="font-mono tabular-nums"
                />
              </div>

              <div className="space-y-2 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] p-3">
                <label
                  htmlFor="set-daily-req-limit"
                  className="text-xs font-medium text-[var(--color-text-secondary)] block"
                >
                  Daily Request Limit (Used Today)
                </label>

                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant={customDailyLimit === "" ? "default" : "outline"}
                    onClick={() => setCustomDailyLimit("")}
                    data-testid="admin-daily-preset-default"
                    className="font-mono text-xs"
                  >
                    Default ({formatNumber(globalDailyLimit)})
                  </Button>
                  {DAILY_LIMIT_PRESETS.map((preset) => (
                    <Button
                      key={preset}
                      type="button"
                      size="sm"
                      variant={
                        String(preset) === String(customDailyLimit)
                          ? "default"
                          : "outline"
                      }
                      onClick={() => setCustomDailyLimit(String(preset))}
                      className="font-mono tabular-nums text-xs"
                    >
                      {formatNumber(preset)}
                    </Button>
                  ))}
                </div>

                <Input
                  id="set-daily-req-limit"
                  type="number"
                  min={1}
                  max={100000}
                  placeholder={`Custom daily limit (leave empty for default ${globalDailyLimit})`}
                  value={customDailyLimit}
                  onChange={(e) => setCustomDailyLimit(e.target.value)}
                  data-testid="admin-set-daily-limit-input"
                  className="font-mono tabular-nums"
                />
              </div>
            </div>
          )}

          <div className="space-y-1.5">
            <label
              htmlFor="grant-token-note"
              className="text-xs font-medium text-[var(--color-text-secondary)]"
            >
              Audit Note (optional)
            </label>
            <Input
              id="grant-token-note"
              type="text"
              maxLength={300}
              placeholder="e.g. Demo evaluation boost or research quota increase"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              data-testid="admin-grant-note-input"
            />
          </div>

          <div className="flex items-center justify-between rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] px-3 py-2 text-xs">
            <span className="text-[var(--color-text-muted)]">New Token Allocation</span>
            <Badge variant="info" className="font-mono tabular-nums">
              {formatNumber(previewNextLimit)} tokens
            </Badge>
          </div>

          {error && (
            <p role="alert" className="text-xs text-rose-500">
              {error}
            </p>
          )}

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-[var(--color-border)]">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={submitting}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              loading={submitting}
              data-testid="admin-grant-tokens-submit"
            >
              {mode === "ADD" ? "Grant Tokens" : "Save Quota"}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default function GrantAiTokensModal({
  user,
  globalDailyLimit = 50,
  initialMode = "ADD",
  isOpen,
  onClose,
  onSuccess,
}) {
  if (!isOpen || !user) return null;
  return (
    <GrantAiTokensDialogBody
      key={`${user.id}:${initialMode}:${user.aiTokenQuotaLimit ?? ""}:${user.aiDailyQuotaLimit ?? ""}`}
      user={user}
      globalDailyLimit={globalDailyLimit}
      initialMode={initialMode}
      onClose={onClose}
      onSuccess={onSuccess}
    />
  );
}

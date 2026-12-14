import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Code2,
  Download,
  FileText,
  Loader2,
  Printer,
  X,
} from "lucide-react";
import { Button } from "../../common/Button.jsx";

export function ExportTestReportModal({
  isOpen,
  onClose,
  title = "Export Report",
  subtitle = "Download a formatted report or structured JSON",
  pdfAvailable = true,
  pdfDisabledReason = "Run tests first to generate an assessment PDF.",
  jsonAvailable = true,
  printAvailable = true,
  onExportPdf,
  onExportJson,
  onPrintView,
}) {
  const [busyAction, setBusyAction] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e) => {
      if (e.key === "Escape" && !busyAction) {
        setError("");
        onClose?.();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, busyAction, onClose]);

  if (!isOpen) return null;

  const handleClose = () => {
    if (busyAction) return;
    setError("");
    onClose?.();
  };

  const runAction = async (key, fn) => {
    if (typeof fn !== "function" || busyAction) return;
    setBusyAction(key);
    setError("");
    try {
      await fn();
      onClose?.();
    } catch (err) {
      setError(
        err?.response?.data?.message ||
          err?.message ||
          `Could not export ${key.toUpperCase()} report.`,
      );
    } finally {
      setBusyAction(null);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/65 p-4 font-sans"
      onClick={handleClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] overflow-hidden"
      >
        <div className="px-5 py-4 border-b border-[var(--color-border)] flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="p-2 rounded-md bg-[var(--color-surface-secondary)] border border-[var(--color-border)] text-[var(--color-text-secondary)] shrink-0">
              <Download size={16} />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-[var(--color-text)] truncate m-0">
                {title}
              </h3>
              <p className="text-xs text-[var(--color-text-muted)] truncate mt-0.5 mb-0">
                {subtitle}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close export modal"
            disabled={Boolean(busyAction)}
            className="p-1.5 rounded-md text-[var(--color-text-muted)] hover:text-[var(--color-text)] hover:bg-[var(--color-surface-secondary)] transition-colors duration-150 cursor-pointer disabled:opacity-50"
          >
            <X size={16} />
          </button>
        </div>

        <div className="p-5 space-y-3">
          {error && (
            <div
              role="alert"
              className="px-3.5 py-2.5 rounded-md border border-rose-500/20 bg-rose-500/10 text-rose-400 text-xs flex items-start gap-2"
            >
              <AlertTriangle size={14} className="shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {onExportPdf && (
            <button
              type="button"
              disabled={!pdfAvailable || Boolean(busyAction)}
              onClick={() => runAction("pdf", onExportPdf)}
              className="w-full text-left p-3.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] hover:border-[var(--color-border-strong)] hover:bg-[var(--color-surface-secondary)]/60 transition-colors duration-150 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed flex items-start gap-3"
            >
              <div className="p-2 rounded-md bg-[var(--color-surface-secondary)] border border-[var(--color-border)] text-[var(--color-text-secondary)] shrink-0">
                {busyAction === "pdf" ? (
                  <Loader2 size={15} className="animate-spin" />
                ) : (
                  <FileText size={15} />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[var(--color-text)]">
                    Download PDF Report
                  </span>
                  <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-[var(--color-surface-secondary)] text-[var(--color-text-muted)] border border-[var(--color-border)]">
                    .pdf
                  </span>
                </div>
                <p className="text-[11px] text-[var(--color-text-muted)] mt-1 mb-0 leading-relaxed">
                  {pdfAvailable
                    ? "Formatted A4 executive report with coverage metrics, failures, and test outcomes."
                    : pdfDisabledReason}
                </p>
              </div>
            </button>
          )}

          {onExportJson && (
            <button
              type="button"
              disabled={!jsonAvailable || Boolean(busyAction)}
              onClick={() => runAction("json", onExportJson)}
              className="w-full text-left p-3.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] hover:border-[var(--color-border-strong)] hover:bg-[var(--color-surface-secondary)]/60 transition-colors duration-150 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed flex items-start gap-3"
            >
              <div className="p-2 rounded-md bg-[var(--color-surface-secondary)] border border-[var(--color-border)] text-[var(--color-text-secondary)] shrink-0">
                {busyAction === "json" ? (
                  <Loader2 size={15} className="animate-spin" />
                ) : (
                  <Code2 size={15} />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[var(--color-text)]">
                    Download Normalized JSON
                  </span>
                  <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-[var(--color-surface-secondary)] text-[var(--color-text-muted)] border border-[var(--color-border)]">
                    .json
                  </span>
                </div>
                <p className="text-[11px] text-[var(--color-text-muted)] mt-1 mb-0 leading-relaxed">
                  Machine-readable coverage, endpoints/screens, and failure diagnostics for CI/CD.
                </p>
              </div>
            </button>
          )}

          {onPrintView && (
            <button
              type="button"
              disabled={!printAvailable || Boolean(busyAction)}
              onClick={() => runAction("print", onPrintView)}
              className="w-full text-left p-3.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] hover:border-[var(--color-border-strong)] hover:bg-[var(--color-surface-secondary)]/60 transition-colors duration-150 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed flex items-start gap-3"
            >
              <div className="p-2 rounded-md bg-[var(--color-surface-secondary)] border border-[var(--color-border)] text-[var(--color-text-secondary)] shrink-0">
                <Printer size={15} />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[var(--color-text)]">
                    Printable Executive View
                  </span>
                  <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-[var(--color-surface-secondary)] text-[var(--color-text-muted)] border border-[var(--color-border)]">
                    Print
                  </span>
                </div>
                <p className="text-[11px] text-[var(--color-text-muted)] mt-1 mb-0 leading-relaxed">
                  Open the full executive report layout ready for printing or browser Save as PDF.
                </p>
              </div>
            </button>
          )}
        </div>

        <div className="px-5 py-3 border-t border-[var(--color-border)] bg-[var(--color-surface-secondary)]/40 flex justify-end">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={handleClose}
            disabled={Boolean(busyAction)}
          >
            Close
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

import React from "react";
import { AlertTriangle, RefreshCw, Home, Copy, Check } from "lucide-react";

export default class GlobalErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null, errorInfo: null, copied: false };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    console.error("[GlobalErrorBoundary] Uncaught application error:", error, errorInfo);
    this.setState({ errorInfo });
  }

  handleReload = () => {
    window.location.reload();
  };

  handleReset = () => {
    this.setState({ hasError: false, error: null, errorInfo: null });
  };

  handleCopy = () => {
    const errorDetails = `${this.state.error?.message}\n\nStack:\n${this.state.error?.stack || ""}\n\nComponent Stack:\n${this.state.errorInfo?.componentStack || ""}`;
    navigator.clipboard.writeText(errorDetails);
    this.setState({ copied: true });
    setTimeout(() => this.setState({ copied: false }), 2000);
  };

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[var(--color-bg)] text-[var(--color-text)] flex items-center justify-center p-6 font-sans">
          <div className="max-w-xl w-full bg-[var(--color-surface)] border border-[var(--color-border)] rounded-lg p-8 flex flex-col items-center text-center">
            <div className="w-12 h-12 rounded-lg bg-[var(--color-danger)]/10 border border-[var(--color-danger)]/25 text-[var(--color-danger)] flex items-center justify-center mb-5">
              <AlertTriangle size={24} />
            </div>

            <h1 className="text-lg font-semibold text-[var(--color-text)] mb-2">
              Application Encountered an Error
            </h1>
            <p className="text-sm text-[var(--color-text-secondary)] mb-6 leading-relaxed max-w-md">
              A component error prevented this view from rendering. Your project files and test data remain completely safe.
            </p>

            <div className="flex flex-wrap items-center justify-center gap-2.5 mb-6">
              <button
                type="button"
                onClick={this.handleReload}
                className="flex items-center gap-2 px-4 py-2 bg-[var(--color-primary)] hover:bg-[var(--color-primary-hover)] text-[var(--color-primary-foreground)] rounded-md text-xs font-semibold transition-colors duration-150 active:scale-[0.98] cursor-pointer"
              >
                <RefreshCw size={14} />
                Refresh Page
              </button>
              <button
                type="button"
                onClick={() => {
                  window.location.href = "/projects";
                }}
                className="flex items-center gap-2 px-4 py-2 bg-[var(--color-surface-secondary)] hover:bg-[var(--color-surface-muted)] border border-[var(--color-border)] text-[var(--color-text)] rounded-md text-xs font-semibold transition-colors duration-150 active:scale-[0.98] cursor-pointer"
              >
                <Home size={14} />
                Back to Projects
              </button>
              <button
                type="button"
                onClick={this.handleCopy}
                className="flex items-center gap-2 px-3 py-2 bg-[var(--color-surface-secondary)] hover:bg-[var(--color-surface-muted)] border border-[var(--color-border)] text-[var(--color-text-secondary)] hover:text-[var(--color-text)] rounded-md text-xs font-medium transition-colors duration-150 active:scale-[0.98] cursor-pointer"
                title="Copy error details"
              >
                {this.state.copied ? <Check size={14} className="text-[var(--color-success)]" /> : <Copy size={14} />}
                <span>{this.state.copied ? "Copied" : "Copy Error"}</span>
              </button>
            </div>

            {this.state.error && (
              <details className="w-full text-left bg-[var(--color-surface-secondary)] border border-[var(--color-border)] rounded-md p-3.5 text-xs font-mono text-[var(--color-text-secondary)] overflow-hidden">
                <summary className="cursor-pointer text-[var(--color-danger)] font-semibold mb-2 select-none">
                  {this.state.error.name}: {this.state.error.message}
                </summary>
                <pre className="mt-2 overflow-x-auto text-[11px] leading-relaxed text-[var(--color-text-secondary)] max-h-48 whitespace-pre-wrap">
                  {this.state.error.stack}
                </pre>
              </details>
            )}
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

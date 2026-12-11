import { AlertTriangle, CheckCircle2, Info } from "lucide-react";

const STATUS = {
  READY: {
    label: "Ready",
    className: "bg-emerald-500/10 text-emerald-400 border-emerald-500/20",
    Icon: CheckCircle2,
  },
  RECOMMENDED: {
    label: "Recommended",
    className: "bg-sky-500/10 text-sky-400 border-sky-500/20",
    Icon: Info,
  },
  MISSING_DEPENDENCY: {
    label: "Setup missing",
    className: "bg-amber-500/10 text-amber-400 border-amber-500/20",
    Icon: AlertTriangle,
  },
  USER_CONFIRMATION_REQUIRED: {
    label: "Needs confirmation",
    className: "bg-amber-500/10 text-amber-400 border-amber-500/20",
    Icon: AlertTriangle,
  },
  UNSUPPORTED: {
    label: "Unsupported",
    className: "bg-rose-500/10 text-rose-400 border-rose-500/20",
    Icon: AlertTriangle,
  },
};

export default function TestSetupStatus({ setup, compact = false }) {
  if (!setup) return null;
  const state = STATUS[setup.status] || STATUS.USER_CONFIRMATION_REQUIRED;
  const Icon = state.Icon;
  const framework = setup.framework ? String(setup.framework).toUpperCase() : "TEST RUNNER";
  const displayFramework = setup.framework === "supertest" && setup.runner === "jest"
    ? "JEST + SUPERTEST"
    : framework;
  const usesCovaiRuntime = setup.provider === "covai" && setup.readyForExecution;
  const label = usesCovaiRuntime ? "CovAI runtime" : state.label;
  const title = usesCovaiRuntime
    ? `${displayFramework} is not installed in this project. CovAI runs tests with its bundled ${displayFramework}; your package.json is not modified.`
    : setup.readyForExecution
    ? `${displayFramework} is ready for execution`
    : setup.status === "MISSING_DEPENDENCY"
      ? `${displayFramework} scenarios exist, but the required test setup is missing`
      : `${displayFramework} is the recommended generation setup; confirm it before execution`;

  return (
    <span
      title={title}
      className={`inline-flex items-center gap-1.5 border rounded-md font-mono ${compact ? "px-1.5 py-0.5 text-[10px]" : "px-2 py-1 text-[11px]"} ${state.className}`}
    >
      <Icon size={compact ? 10 : 12} />
      <span>{displayFramework}</span>
      <span className="opacity-80">· {label}</span>
    </span>
  );
}

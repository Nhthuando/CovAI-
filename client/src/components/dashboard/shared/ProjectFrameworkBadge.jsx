import { FlaskConical } from "lucide-react";
import { TEST_UI } from "./testingUiTokens.js";

const FRAMEWORK_LABELS = {
  jest: "JEST",
  vitest: "VITEST",
  supertest: "SUPERTEST",
  playwright: "PLAYWRIGHT",
  playwright_api: "PLAYWRIGHT API",
  cypress: "CYPRESS",
  mocha: "MOCHA",
};

function normalizeFramework(value) {
  const raw = typeof value === "object" ? value?.name || value?.framework : value;
  const key = String(raw || "").trim().toLowerCase().replace(/\s+/g, "_");
  if (!key) return null;
  return FRAMEWORK_LABELS[key] || key.replace(/_/g, " ").toUpperCase();
}

export default function ProjectFrameworkBadge({
  frameworks = [],
  loading = false,
  onClick,
  title,
}) {
  const values = Array.isArray(frameworks) ? frameworks : [frameworks];
  const labels = Array.from(
    new Set(values.map(normalizeFramework).filter(Boolean)),
  );
  const label = loading
    ? "DETECTING..."
    : labels.length > 0
      ? labels.join(" + ")
      : "NOT DETECTED";
  const accessibleTitle =
    title ||
    (labels.length > 0
      ? `Frameworks detected in the uploaded project: ${labels.join(", ")}`
      : "No supported test framework was detected in the uploaded project");
  const className = `${TEST_UI.badgeNeutral} ${
    onClick
      ? "cursor-pointer hover:bg-[var(--color-surface-muted)] hover:text-[var(--color-text)] transition-colors duration-150"
      : ""
  }`;
  const content = (
    <>
      <FlaskConical size={11} aria-hidden="true" />
      <span>{label}</span>
    </>
  );

  if (onClick) {
    return (
      <button type="button" onClick={onClick} title={accessibleTitle} className={className}>
        {content}
      </button>
    );
  }

  return (
    <span title={accessibleTitle} className={className}>
      {content}
    </span>
  );
}

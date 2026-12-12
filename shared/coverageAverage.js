/**
 * Computes the arithmetic mean of the 4 standard code coverage parameters
 * (Branches, Lines, Functions, Statements) rounded to 1 decimal place.
 * Returns null if none of the 4 coverage metrics is a finite number.
 *
 * Accepts common key conventions across Unit, Integration, System, and Unified views:
 * - { branches, lines, functions, statements }
 * - { branchesPct, linesPct, funcsPct, stmtsPct }
 * - { branch, line, function, statement }
 */
export function computeFourMetricAveragePct(metrics = null) {
  if (!metrics || typeof metrics !== "object") return null;

  const pickNumber = (...keys) => {
    for (const key of keys) {
      const raw = metrics[key];
      if (raw === null || raw === undefined || raw === "") continue;
      if (typeof raw === "object" && raw !== null) {
        const nested = raw.pct;
        if (nested !== null && nested !== undefined && nested !== "") {
          const num = Number(nested);
          if (Number.isFinite(num)) return num;
        }
        continue;
      }
      const num = Number(raw);
      if (Number.isFinite(num)) return num;
    }
    return null;
  };

  const branches = pickNumber("branchesPct", "branches", "branch", "coverageBranchesPct");
  const lines = pickNumber("linesPct", "lines", "line", "coverageLinesPct");
  const functions = pickNumber(
    "funcsPct",
    "functionsPct",
    "functions",
    "function",
    "coverageFunctionsPct",
  );
  const statements = pickNumber(
    "stmtsPct",
    "statementsPct",
    "statements",
    "statement",
    "coverageStatementsPct",
  );

  const present = [branches, lines, functions, statements].filter((v) => v !== null);
  if (present.length === 0) return null;

  const sum =
    (branches ?? 0) +
    (lines ?? 0) +
    (functions ?? 0) +
    (statements ?? 0);

  return Number((sum / 4).toFixed(1));
}

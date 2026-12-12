/**
 * Pure helpers to determine whether System Test has unconfigured environment
 * variables or incomplete setup that should prompt the user before execution.
 */

export function getMissingSystemEnvVariables(report) {
  if (!report || typeof report !== "object") return [];
  const missing = [];
  const seen = new Set();

  for (const service of Array.isArray(report.externalServices)
    ? report.externalServices
    : []) {
    const vars = Array.isArray(service?.variables) ? service.variables : [];
    const hasUnsetVar = vars.some(
      (v) => v && v.status !== "MANAGED" && v.status !== "PRESENT",
    );
    const isRequired = ["NEEDS_CONFIG", "HARDCODED"].includes(service?.status);
    if (!isRequired && !hasUnsetVar) continue;

    for (const v of vars) {
      if (!v || v.status === "MANAGED" || v.status === "PRESENT") continue;
      const key = `${v.envFile || ""}:${v.name || ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      missing.push({
        name: v.name,
        envFile: v.envFile || ".env",
        serviceId: service.id || null,
        serviceLabel: service.label || "Service",
        required: isRequired,
      });
    }
  }

  for (const row of Array.isArray(report.environment)
    ? report.environment
    : []) {
    if (!row || row.status === "MANAGED" || row.status === "PRESENT") continue;
    const key = `${row.envFile || ""}:${row.name || ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    missing.push({
      name: row.name,
      envFile: row.envFile || ".env",
      serviceId: row.provider || null,
      serviceLabel: row.provider || "Environment",
      required: Boolean(row.required),
    });
  }

  return missing;
}

export function shouldPromptSetupBeforeRun(report, { executionMode = "full" } = {}) {
  if (executionMode !== "full" || !report || typeof report !== "object") {
    return false;
  }
  if (report.ready === false) return true;
  const hasRequiredServiceGap =
    Array.isArray(report.externalServices) &&
    report.externalServices.some((s) =>
      ["NEEDS_CONFIG", "HARDCODED"].includes(s?.status),
    );
  if (hasRequiredServiceGap) return true;
  return getMissingSystemEnvVariables(report).length > 0;
}

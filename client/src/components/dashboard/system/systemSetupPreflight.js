/**
 * Pure helpers to determine whether System Test has unconfigured environment
 * variables or incomplete setup that should prompt the user before execution.
 */

export function getMissingSystemEnvVariables(report) {
  if (!report || typeof report !== "object") return [];
  const missing = [];
  const seen = new Map();
  function add(row) {
    if (!row.name) return;
    const key = JSON.stringify([row.envFile, row.name]);
    const previous = seen.get(key);
    if (previous) {
      previous.required ||= row.required;
      return;
    }
    seen.set(key, row);
    missing.push(row);
  }

  for (const service of Array.isArray(report.externalServices)
    ? report.externalServices
    : []) {
    const vars = Array.isArray(service?.variables) ? service.variables : [];
    const hasUnsetVar = vars.some(
      (v) => v && v.status !== "MANAGED" && v.status !== "PRESENT",
    );
    const isHardcoded = service?.status === "HARDCODED";
    const isNeedsConfig = service?.status === "NEEDS_CONFIG";
    if (!isHardcoded && !isNeedsConfig && !hasUnsetVar) continue;

    for (const v of vars) {
      if (!v || v.status === "MANAGED" || v.status === "PRESENT") continue;
      add({
        name: v.name,
        envFile: v.envFile || ".env",
        serviceId: service.id || null,
        serviceLabel: service.label || "Service",
        required:
          isHardcoded ||
          Boolean(v.required) ||
          (v.status === "MISSING" && service.status !== "OPTIONAL"),
      });
    }
  }

  for (const row of Array.isArray(report.environment)
    ? report.environment
    : []) {
    if (!row || row.status === "MANAGED" || row.status === "PRESENT") continue;
    const isRowRequired = Boolean(row.required) || row.status === "MISSING";
    if (!isRowRequired) continue;
    add({
      name: row.name,
      envFile: row.envFile || ".env",
      serviceId: row.provider?.id || (typeof row.provider === "string" ? row.provider : null),
      serviceLabel: row.provider?.label || "Environment",
      required: true,
    });
  }

  return missing;
}

export function shouldPromptSetupBeforeRun(report, { executionMode = "full" } = {}) {
  if (executionMode !== "full") return false;
  if (report?.ready !== true) return true;
  const hasRequiredServiceGap =
    Array.isArray(report.externalServices) &&
    report.externalServices.some((s) =>
      ["NEEDS_CONFIG", "HARDCODED"].includes(s?.status),
    );
  if (hasRequiredServiceGap) return true;
  return getMissingSystemEnvVariables(report).length > 0;
}

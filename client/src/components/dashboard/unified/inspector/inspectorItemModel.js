/**
 * Pure presentation helpers for SlideOverInspectorDrawer headings and metadata.
 */

export function resolveInspectorDisplayModel(effectiveItem) {
  if (!effectiveItem) {
    return {
      isRun: false,
      pillar: "unit",
      status: "pass",
      title: "Diagnostic Inspector",
    };
  }

  const isRun =
    effectiveItem.inspectorType === "run" ||
    Boolean(effectiveItem.startedAt && effectiveItem.type);

  const pillar = isRun
    ? effectiveItem.type
    : effectiveItem.pillar || effectiveItem.diagnostics?.suspectLayer || "unit";

  const status = isRun
    ? effectiveItem.status
    : effectiveItem.status ||
      (effectiveItem.priority === "CRITICAL" || effectiveItem.priority === "HIGH"
        ? "fail"
        : effectiveItem.priority === "MEDIUM"
          ? "warn"
          : "pass");

  const projectName = String(
    effectiveItem.projectName || effectiveItem.rawItem?.projectName || "",
  ).trim();
  const runType = String(
    effectiveItem.type || effectiveItem.rawItem?.type || "",
  ).trim();
  const explicitTitle = String(effectiveItem.title || "").trim();

  let title;
  if (isRun) {
    if (explicitTitle) {
      title = explicitTitle;
    } else if (projectName && runType) {
      title = `${projectName} • ${runType}`;
    } else if (projectName) {
      title = projectName;
    } else if (runType) {
      title = `${runType} • ${String(effectiveItem.id || "").slice(0, 10)}`;
    } else {
      title = `Execution Run ${String(effectiveItem.id || "").slice(0, 10)}`;
    }
  } else {
    title = explicitTitle || effectiveItem.moduleName || "Diagnostic Inspector";
  }

  return {
    isRun,
    pillar,
    status,
    title,
  };
}

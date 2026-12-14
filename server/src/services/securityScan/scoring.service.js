import { SEVERITY_ORDER, getRuleMetadata, normalizeSeverity } from "./rules.js";

const SEVERITY_PENALTY = Object.freeze({
  CRITICAL: 25,
  HIGH: 12,
  MEDIUM: 5,
  LOW: 2,
});

export const buildFindingFingerprint = ({ type, file, line }) =>
  `${String(type || "UNKNOWN").toUpperCase()}::${String(file || "unknown")}::${line ?? 0}`;

export const computeGrade = (score, criticalCount = 0) => {
  if (score >= 90 && criticalCount === 0) return "A";
  if (score >= 75 && criticalCount === 0) return "B";
  if (score >= 55) return "C";
  if (score >= 35) return "D";
  return "F";
};

export const computeSecurityScore = (findings = []) => {
  const bySeverity = {
    CRITICAL: 0,
    HIGH: 0,
    MEDIUM: 0,
    LOW: 0,
  };
  const byCategory = {};
  const byOwasp = {};
  const affectedFiles = new Set();

  let penalty = 0;

  for (const item of findings) {
    const severity = normalizeSeverity(item?.severity);
    bySeverity[severity] = (bySeverity[severity] || 0) + 1;
    penalty += SEVERITY_PENALTY[severity] || 2;

    if (item?.file) {
      affectedFiles.add(item.file);
    }

    const meta = getRuleMetadata(item?.type);
    const category = item?.category || meta.category || "General Security";
    byCategory[category] = (byCategory[category] || 0) + 1;

    const owasp = item?.owasp || meta.owasp;
    if (owasp) {
      byOwasp[owasp] = (byOwasp[owasp] || 0) + 1;
    }
  }

  const score = Math.max(0, Math.min(100, 100 - penalty));
  const grade = computeGrade(score, bySeverity.CRITICAL);

  return {
    score,
    grade,
    bySeverity,
    byCategory,
    byOwasp,
    filesAffected: affectedFiles.size,
  };
};

export const enrichFinding = (finding, findingMetaMap = {}) => {
  const severity = normalizeSeverity(finding?.severity);
  const type = String(finding?.type || "UNKNOWN").toUpperCase();
  const baseMeta = getRuleMetadata(type);
  const fp = buildFindingFingerprint({ type, file: finding?.file, line: finding?.line });
  const customMeta = findingMetaMap?.[fp] || null;

  return {
    id: finding?.id,
    snapshotId: finding?.snapshotId,
    type,
    severity,
    file: finding?.file || "unknown",
    line: finding?.line ?? null,
    description: finding?.description || "",
    createdAt: finding?.createdAt || null,
    ruleId: baseMeta.ruleId,
    title: baseMeta.title,
    category: customMeta?.category || baseMeta.category,
    cwe: customMeta?.cwe || baseMeta.cwe || null,
    owasp: customMeta?.owasp || baseMeta.owasp || null,
    remediation: customMeta?.remediation || baseMeta.remediation || null,
    confidence: customMeta?.confidence || baseMeta.confidence || "MEDIUM",
    source: customMeta?.source || "STATIC",
  };
};

export const sortFindings = (findings = []) =>
  [...findings].sort((a, b) => {
    const sevDiff =
      SEVERITY_ORDER[normalizeSeverity(a?.severity)] -
      SEVERITY_ORDER[normalizeSeverity(b?.severity)];
    if (sevDiff !== 0) return sevDiff;
    const fileDiff = String(a?.file || "").localeCompare(String(b?.file || ""));
    if (fileDiff !== 0) return fileDiff;
    const lineDiff = (a?.line || 0) - (b?.line || 0);
    if (lineDiff !== 0) return lineDiff;
    return String(a?.type || "").localeCompare(String(b?.type || ""));
  });

export const parseJobResultJson = (resultJson) => {
  if (!resultJson || typeof resultJson !== "string") return {};
  try {
    const parsed = JSON.parse(resultJson);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (err) {
    console.warn("[SecurityScan] Failed to parse job resultJson:", err?.message || err);
    return {};
  }
};

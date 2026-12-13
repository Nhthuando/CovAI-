import { snapshotIdentity } from "./systemAssessmentWorkspace.service.js";

// Only pass locations to the generator. Reports also contain logs and user data.
export async function generationCoverageGaps({ db, snapshotId, rootDir, framework, executionMode }) {
  const assessments = db.systemTestAssessment;
  if (!assessments?.findFirst) return [];
  try {
    const latest = await assessments.findFirst({
      where: { snapshotId, runner: framework, executionMode, status: "COMPLETED" },
      orderBy: { createdAt: "desc" },
      select: { id: true, sourceHash: true },
    });
    if (!latest || latest.sourceHash !== snapshotIdentity(rootDir).sourceHash) return [];
    const assessment = await assessments.findUnique({
      where: { id: latest.id },
      select: { reportJson: true },
    });
    const tiers = assessment?.reportJson?.coverage?.tiers;
    const gaps = [];
    for (const tier of ["frontend", "backend"]) {
      if (tiers?.[tier]?.status !== "MEASURED") continue;
      for (const file of tiers[tier].files ?? []) {
        const lines = new Set();
        for (const source of [file.uncoveredBranches, file.uncoveredFunctions, file.uncoveredLines]) {
          for (const entry of source ?? []) {
            const line = Number(entry?.line ?? entry);
            if (Number.isSafeInteger(line) && line > 0) lines.add(line);
            if (lines.size === 8) break;
          }
          if (lines.size === 8) break;
        }
        if (!lines.size) continue;
        const counter = file.counters?.branches;
        const missedBranches = Math.max(0, (counter?.total ?? 0) - (counter?.covered ?? 0));
        gaps.push({ filePath: file.filePath, lines: [...lines], missedBranches });
      }
    }
    return gaps.sort((a, b) => b.missedBranches - a.missedBranches || b.lines.length - a.lines.length).slice(0, 24);
  } catch (error) {
    console.warn("[SystemGeneration] Prior coverage unavailable", error.message);
    return [];
  }
}

import path from "path";
import { parseJavaScriptFile } from "./babelParser.service.js";
import { discoverSnapshotSourceFiles } from "./fileDiscovery.service.js";
import { extractFunctions } from "./functionExtraction.service.js";
import {
  PROJECT_STRUCTURE_SCHEMA_VERSION,
  DIAGNOSTIC_CATEGORIES,
  MODULE_FORMATS,
} from "./projectStructure.constants.js";
import {
  resolveProjectDependencies,
  extractFileDependencyMetadata,
} from "./projectStructureDependencies.service.js";
import {
  classifyProjectStructureRole,
  classifyProjectStructureDomain,
} from "./projectStructureRoles.service.js";
import { buildProjectStructureTree } from "./projectStructureTree.service.js";
import { buildProjectArchitectureOverview } from "./projectArchitectureOverview.service.js";
import { createNodeId } from "../utils/projectStructureId.util.js";

const languageFor = (relativePath) =>
  path.extname(relativePath).slice(1).toLowerCase();
const projectFormat = (files) => {
  const formats = new Set(
    files
      .map((file) => file.moduleFormat)
      .filter((format) => format !== MODULE_FORMATS.UNKNOWN),
  );
  return formats.size > 1 || formats.has(MODULE_FORMATS.MIXED)
    ? MODULE_FORMATS.MIXED
    : formats.values().next().value || MODULE_FORMATS.UNKNOWN;
};

export const analyzeProjectStructure = (
  rootDir,
  { snapshotId = null, onProgress = null } = {},
) => {
  const reportProgress = (value) => {
    if (typeof onProgress !== "function") return;
    try {
      onProgress(Math.max(0, Math.min(100, Math.round(value))));
    } catch (error) {
      console.warn("[ProjectStructure] Progress callback failed:", error?.message || error);
    }
  };
  const discovery = discoverSnapshotSourceFiles(rootDir);
  reportProgress(10);
  const diagnostics = [...discovery.diagnostics];
  const files = [];
  const totalFiles = discovery.files.length || 1;
  for (let index = 0; index < discovery.files.length; index += 1) {
    const { absolutePath, relativePath } = discovery.files[index];
    const role = classifyProjectStructureRole(relativePath);
    const domain = classifyProjectStructureDomain(relativePath, role.role);
    const parsed = parseJavaScriptFile(absolutePath);
    const depMeta = parsed.success
      ? extractFileDependencyMetadata(parsed.ast)
      : { moduleFormat: MODULE_FORMATS.UNKNOWN, references: [] };
    const file = {
      id: createNodeId(relativePath),
      relativePath,
      language: languageFor(relativePath),
      role: role.role,
      roleEvidence: role.evidence,
      roleConfidence: role.confidence,
      domain,
      lineCount: parsed.lineCount || 0,
      moduleFormat: depMeta.moduleFormat,
      imports: [],
      importedBy: [],
      diagnostics: [],
      functions: [],
      _references: depMeta.references,
    };
    if (!parsed.success) {
      const diagnostic = {
        category: DIAGNOSTIC_CATEGORIES.PARSE,
        severity: "warning",
        path: relativePath,
        message: parsed.error,
      };
      file.diagnostics.push(diagnostic);
      diagnostics.push(diagnostic);
    } else file.functions = extractFunctions(parsed.ast, relativePath);
    files.push(file);
    reportProgress(10 + ((index + 1) / totalFiles) * 60);
  }
  if (files.length === 0)
    diagnostics.push({
      category: DIAGNOSTIC_CATEGORIES.DISCOVERY,
      severity: "warning",
      message: "No supported source files were found",
    });
  const dependencies = resolveProjectDependencies({ rootDir, files });
  reportProgress(78);
  const functions = files.flatMap((file) =>
    file.functions.map((item) => ({ ...item, dependencies: file.imports })),
  );
  const exportedFunctionCount = functions.filter(
    (item) => item.exported,
  ).length;
  const architecture = buildProjectArchitectureOverview({
    files,
    edges: dependencies.edges,
    functions,
  });
  reportProgress(88);
  const domains = [...new Set(files.map((file) => file.domain))].sort();
  return {
    schemaVersion: PROJECT_STRUCTURE_SCHEMA_VERSION,
    snapshotId,
    analyzedAt: new Date().toISOString(),
    summary: {
      totalFiles: files.length,
      totalFunctions: functions.length,
      exportedFunctionCount,
      domains,
      moduleFormat: projectFormat(files),
      externalDependencies: dependencies.externalDependencies.map(
        ({ name }) => name,
      ),
    },
    graph: {
      nodes: files.map(({ ast, _references, ...file }) => file),
      edges: dependencies.edges,
      externalDependencies: dependencies.externalDependencies,
    },
    tree: buildProjectStructureTree(files),
    functions,
    architecture,
    diagnostics,
  };
};

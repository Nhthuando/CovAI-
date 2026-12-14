import { getAIModelHeaders } from "./aiModel.service.js";
import axiosLibrary from "axios";
import { prepareEditorRequest } from "./editorAwareRequest";
import {
  beginJobAdmission,
  failJobAdmission,
  resolveJobAdmission,
} from "./jobAdmission.js";
import {
  API_BASE as SESSION_API_BASE,
  getAccessToken,
  installAxiosAuthRefresh,
} from "../lib/authSession.js";
const axios = axiosLibrary.create();
axios.interceptors.request.use(async (config) => {
  await prepareEditorRequest(config.url, { method: config.method });
  return config;
});
installAxiosAuthRefresh(axios);

const API_BASE = SESSION_API_BASE;

const getAuthHeaders = () => {
  const token = getAccessToken();
  return {
    ...getAIModelHeaders(),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
};

/**
 * Fetch detected system test frameworks and tests status for a project/snapshot
 */
export const getSystemTestFrameworks = async (projectId, snapshotId = null) => {
  const params = new URLSearchParams();
  if (snapshotId) {
    params.append("snapshotId", snapshotId);
  }
  const headers = getAuthHeaders();
  const response = await axios.get(
    `${API_BASE}/projects/${projectId}/system-test/frameworks?${params.toString()}`,
    { headers },
  );
  return response.data;
};

/**
 * Trigger full or targeted system test execution
 */
export const runSystemTest = async (
  snapshotId,
  {
    framework = "playwright",
    executionMode = "full",
    testFile = null,
    selectedFiles = [],
    selectedTitles = [],
    draftId = null,
    expectedCandidateHash = null,
    draftTests = [],
    headed = false,
    watch,
  } = {},
) => {
  const headers = getAuthHeaders();
  const response = await axios.post(
    `${API_BASE}/coverage/${snapshotId}/system/run`,
    {
      framework,
      executionMode,
      testFile,
      ...(Array.isArray(selectedFiles) && selectedFiles.length > 0
        ? { selectedFiles }
        : {}),
      ...(Array.isArray(selectedTitles) && selectedTitles.length > 0
        ? { selectedTitles }
        : {}),
      ...(draftId ? { draftId } : {}),
      ...(expectedCandidateHash ? { expectedCandidateHash } : {}),
      ...(Array.isArray(draftTests) && draftTests.length ? { draftTests } : {}),
      ...(headed ? { headed: true } : {}),
      ...(watch !== undefined ? { watch } : {}),
    },
    { headers },
  );
  return response.data;
};

/**
 * Backward compatibility aliases
 */
export const runPlaywrightTests = (projectId, snapshotId) =>
  runSystemTest(snapshotId, { framework: "playwright" });

export const runCypressTests = (projectId, snapshotId) =>
  runSystemTest(snapshotId, { framework: "cypress" });

export const runSystemTestAnalysis = (projectId, snapshotId, runner = null) =>
  runSystemTest(snapshotId, { framework: runner || "playwright" });

/**
 * Fetch system test execution summary and coverage metrics
 */
export const getSystemTestSummary = async (snapshotId, params = {}) => {
  const headers = getAuthHeaders();
  const response = await axios.get(
    `${API_BASE}/coverage/${snapshotId}/system/summary`,
    { headers, params },
  );
  return response.data;
};

/**
 * Fetch hierarchical scenarios list grouped by test files with breakpoint details
 */
export const getSystemTestScenarios = async (snapshotId, params = {}) => {
  const headers = getAuthHeaders();
  const response = await axios.get(
    `${API_BASE}/coverage/${snapshotId}/system/scenarios`,
    { headers, params },
  );
  return response.data;
};

/**
 * Fetch screenshot or DOM snapshot evidence for a scenario
 */
export const getSystemTestEvidence = async (
  snapshotId,
  scenarioId,
  format = "image",
  { signal } = {},
) => {
  const headers = getAuthHeaders();
  if (format === "dom" || format === "json") {
    const response = await axios.get(
      `${API_BASE}/coverage/${snapshotId}/system/scenarios/${scenarioId}/evidence?type=dom`,
      { headers, signal, timeout: 15000 },
    );
    return response.data;
  }

  const response = await axios.get(
    `${API_BASE}/coverage/${snapshotId}/system/scenarios/${scenarioId}/evidence?type=screenshot`,
    {
      headers: { ...headers, Accept: "image/png" },
      responseType: "blob",
      signal,
      timeout: 15000,
    },
  );
  if (!response.data?.type?.startsWith("image/")) {
    throw new Error("Screenshot unavailable for this scenario");
  }
  return response.data;
};

/**
 * Generate cold-start system tests for projects with 0 tests
 */
export const generateColdStartSystemTests = async (
  snapshotId,
  { framework = "playwright", routes = ["/"], executionMode = "full" } = {},
) => {
  const headers = getAuthHeaders();
  const admissionId = beginJobAdmission({
    type: "SYSTEM_TEST_GENERATION",
    label: "Submitting System Test generation",
  });
  try {
    const response = await axios.post(
      `${API_BASE}/coverage/${snapshotId}/system/generate-tests`,
      { framework, routes, executionMode },
      { headers },
    );
    const task = response.data.data;
    resolveJobAdmission(admissionId, {
      projectId: task?.projectId,
      jobId: task?.id,
      type: "SYSTEM_TEST_GENERATION",
    });
    return task;
  } catch (error) {
    const response = error.response;
    if (
      response?.status === 409 &&
      response.data?.code === "GENERATION_IN_PROGRESS"
    ) {
      const task = response.data.data;
      resolveJobAdmission(admissionId, {
        projectId: task?.projectId,
        jobId: task?.id,
        type: "SYSTEM_TEST_GENERATION",
      });
      return task;
    }
    failJobAdmission(admissionId, error, { type: "SYSTEM_TEST_GENERATION" });
    throw error;
  }
};

/**
 * Read test file content from disk
 */
export const getSystemTestFileContent = async (snapshotId, filePath) => {
  const headers = getAuthHeaders();
  const response = await axios.get(
    `${API_BASE}/coverage/${snapshotId}/system/tests/content?filePath=${encodeURIComponent(
      filePath,
    )}`,
    { headers },
  );
  return response.data;
};

/**
 * Update test file content on disk and database
 */
export const updateSystemTestFileContent = async (
  snapshotId,
  filePath,
  content,
  options = {},
) => {
  const { saveCollaborativeSnapshotFile } =
    await import("../lib/editor/editorModelRegistry");
  const live = await saveCollaborativeSnapshotFile(
    snapshotId,
    filePath,
    content,
  );
  if (live) return live;
  const headers = getAuthHeaders();
  const response = await axios.put(
    `${API_BASE}/coverage/${snapshotId}/system/tests/content`,
    {
      filePath,
      content,
      ...options,
      requestId: options.requestId || crypto.randomUUID(),
    },
    { headers },
  );
  return response.data;
};

/**
 * Execute a single test file quickly
 */
export const runSingleSystemTest = async (
  snapshotId,
  filePath,
  framework = "playwright",
  executionMode = "full",
) => {
  const headers = getAuthHeaders();
  const response = await axios.post(
    `${API_BASE}/coverage/${snapshotId}/system/tests/run-single`,
    { filePath, framework, executionMode },
    { headers },
  );
  return response.data;
};

/**
 * AI optimize test: Boost coverage or Fix breakpoint
 */
export const optimizeSystemTest = async (
  snapshotId,
  { filePath, scenarioId = null, mode = "BOOST_COVERAGE", instruction = "" },
) => {
  const headers = getAuthHeaders();
  const response = await axios.post(
    `${API_BASE}/coverage/${snapshotId}/system/optimize-test`,
    { filePath, scenarioId, mode, instruction },
    { headers },
  );
  return response.data;
};

export const systemEvidenceRequest = async (
  snapshotId,
  path,
  { method = "GET", data, signal } = {},
) => {
  const response = await axios({
    signal,
    url: `${API_BASE}/coverage/${snapshotId}/system/${path}`,
    method,
    data,
    headers: getAuthHeaders(),
  });
  return response.data.data;
};

export const getSystemTestPlans = (snapshotId) =>
  systemEvidenceRequest(snapshotId, 'test-plans');

export const getSystemGenerationStatus = (snapshotId, signal) =>
  systemEvidenceRequest(snapshotId, "generate-tests/status", { signal });

export const fillMissingSystemTests = async (snapshotId, draftId) => {
  const admissionId = beginJobAdmission({
    type: "SYSTEM_TEST_GENERATION",
    label: "Submitting missing System Test generation",
  });
  try {
    const task = await systemEvidenceRequest(
      snapshotId,
      `generation-drafts/${encodeURIComponent(draftId)}/fill-missing`,
      { method: "POST" },
    );
    resolveJobAdmission(admissionId, {
      projectId: task?.projectId,
      jobId: task?.id,
      type: "SYSTEM_TEST_GENERATION",
    });
    return task;
  } catch (error) {
    failJobAdmission(admissionId, error, { type: "SYSTEM_TEST_GENERATION" });
    throw error;
  }
};

export const cancelSystemGeneration = (snapshotId) =>
  systemEvidenceRequest(snapshotId, "generate-tests", { method: "DELETE" });

export const importSystemEnvironment = (snapshotId, body) =>
  systemEvidenceRequest(snapshotId, "setup/environment/import", {
    method: "POST",
    data: body,
  });

export const getSystemRunArtifact = async (
  snapshotId,
  artifactId,
  { signal } = {},
) => {
  const response = await axios.get(
    `${API_BASE}/coverage/${snapshotId}/system/artifacts/${encodeURIComponent(artifactId)}`,
    { headers: getAuthHeaders(), responseType: "blob", signal },
  );
  return response.data;
};

export const downloadSystemAssessmentPdf = async (snapshotId, assessmentId) => {
  const response = await axios.get(
    `${API_BASE}/coverage/${snapshotId}/system/assessments/${assessmentId}/report.pdf`,
    { headers: getAuthHeaders(), responseType: "blob" },
  );
  const url = URL.createObjectURL(response.data);
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = `covai-system-test-${assessmentId}.pdf`;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
};

export const downloadLatestSystemReportPdf = async (snapshotId) => {
  const response = await axios.get(
    `${API_BASE}/coverage/${encodeURIComponent(snapshotId)}/system/report.pdf`,
    { headers: getAuthHeaders(), responseType: "blob" },
  );
  const disposition = response.headers?.["content-disposition"] || "";
  const candidate = disposition.match(/filename="([^"]+)"/)?.[1];
  const filename =
    candidate && /^[a-zA-Z0-9_.-]+$/.test(candidate)
      ? candidate
      : `covai-system-test-report-${snapshotId}.pdf`;
  const url = URL.createObjectURL(response.data);
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return filename;
};

export const getSystemTestCaseDetail = async (
  snapshotId,
  { testFile, testName } = {},
) => {
  const params = new URLSearchParams();
  if (testFile) params.set("testFile", testFile);
  if (testName) params.set("testName", testName);
  const response = await axios.get(
    `${API_BASE}/coverage/${snapshotId}/system/test-case?${params.toString()}`,
    { headers: getAuthHeaders() },
  );
  return response.data;
};

export const addSystemTestCaseApi = async (snapshotId, payload = {}) => {
  const response = await axios.post(
    `${API_BASE}/coverage/${snapshotId}/system/test-case`,
    payload,
    { headers: getAuthHeaders() },
  );
  return response.data;
};

export const updateSystemTestCaseApi = async (snapshotId, payload = {}) => {
  const response = await axios.put(
    `${API_BASE}/coverage/${snapshotId}/system/test-case`,
    payload,
    { headers: getAuthHeaders() },
  );
  return response.data;
};

export const deleteSystemTestCaseApi = async (snapshotId, payload = {}) => {
  const response = await axios.delete(
    `${API_BASE}/coverage/${snapshotId}/system/test-case`,
    { headers: getAuthHeaders(), data: payload },
  );
  return response.data;
};

export const bulkDeleteSystemTestCasesApi = async (snapshotId, payload = {}) => {
  const response = await axios.post(
    `${API_BASE}/coverage/${snapshotId}/system/test-cases/bulk-delete`,
    payload,
    { headers: getAuthHeaders() },
  );
  return response.data;
};

export const aiFixSystemTestCaseApi = async (snapshotId, payload = {}) => {
  const response = await axios.post(
    `${API_BASE}/coverage/${snapshotId}/system/test-case/ai-fix`,
    payload,
    { headers: getAuthHeaders() },
  );
  return response.data;
};

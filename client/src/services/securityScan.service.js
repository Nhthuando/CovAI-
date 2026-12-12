import {
  API_BASE,
  authAwareFetch,
  getAccessToken,
  handleUnauthorizedResponse,
} from "../lib/authSession.js";

const safeGetAccessToken = () => {
  try {
    if (typeof localStorage === "undefined") return null;
    return getAccessToken();
  } catch (err) {
    console.error("[securityScan.service] Failed reading access token:", err);
    return null;
  }
};

const buildAuthHeaders = (includeContentType = true) => {
  const token = safeGetAccessToken();
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(includeContentType ? { "Content-Type": "application/json" } : {}),
  };
};

async function parseJsonResponse(res, fallbackMessage) {
  if (res.status === 401 && typeof handleUnauthorizedResponse === "function") {
    await handleUnauthorizedResponse().catch((err) => {
      console.error("[securityScan.service] 401 recovery failed:", err);
    });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || fallbackMessage);
    err.status = res.status;
    err.code = data.code || null;
    throw err;
  }
  return data;
}

const buildQueryString = (paramsObj = {}) => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(paramsObj)) {
    if (value !== null && value !== undefined && value !== "") {
      params.set(key, String(value));
    }
  }
  const query = params.toString();
  return query ? `?${query}` : "";
};

const parseDownloadFilename = (dispositionHeader, fallbackFilename) => {
  const match = /filename="?([^";\r\n]+)"?/i.exec(String(dispositionHeader || ""));
  return match?.[1]?.trim() || fallbackFilename;
};

export async function getSecurityScanReportApi(
  projectId,
  snapshotId = null,
  fetchImpl = globalThis.fetch,
) {
  if (!projectId) {
    throw new Error("projectId is required");
  }
  const query = buildQueryString({ snapshotId });
  const url = `${API_BASE}/projects/${encodeURIComponent(projectId)}/security-scan${query}`;
  const res = await authAwareFetch(fetchImpl, url, {
    headers: buildAuthHeaders(false),
    credentials: "include",
  });
  const payload = await parseJsonResponse(res, "Failed to fetch security scan report");
  return payload.data;
}

export async function triggerSecurityScanApi(
  projectId,
  { snapshotId = null, includeAi = true } = {},
  fetchImpl = globalThis.fetch,
) {
  if (!projectId) {
    throw new Error("projectId is required");
  }
  const url = `${API_BASE}/projects/${encodeURIComponent(projectId)}/security-scan`;
  const res = await authAwareFetch(fetchImpl, url, {
    method: "POST",
    headers: buildAuthHeaders(true),
    credentials: "include",
    body: JSON.stringify({
      ...(snapshotId ? { snapshotId } : {}),
      includeAi,
    }),
  });
  const payload = await parseJsonResponse(res, "Failed to start security scan");
  return payload.data || payload;
}

export async function getSecurityScanHistoryApi(
  projectId,
  { snapshotId = null, limit = 15 } = {},
  fetchImpl = globalThis.fetch,
) {
  if (!projectId) {
    throw new Error("projectId is required");
  }
  const query = buildQueryString({ snapshotId, limit });
  const url = `${API_BASE}/projects/${encodeURIComponent(projectId)}/security-scan/history${query}`;
  const res = await authAwareFetch(fetchImpl, url, {
    headers: buildAuthHeaders(false),
    credentials: "include",
  });
  const payload = await parseJsonResponse(res, "Failed to fetch security scan history");
  return Array.isArray(payload.data) ? payload.data : [];
}

export async function getSecurityScanRulesApi(
  projectId,
  fetchImpl = globalThis.fetch,
) {
  if (!projectId) {
    throw new Error("projectId is required");
  }
  const url = `${API_BASE}/projects/${encodeURIComponent(projectId)}/security-scan/rules`;
  const res = await authAwareFetch(fetchImpl, url, {
    headers: buildAuthHeaders(false),
    credentials: "include",
  });
  const payload = await parseJsonResponse(res, "Failed to fetch security rules");
  return Array.isArray(payload.data) ? payload.data : [];
}

export async function exportSecurityScanReportApi(
  projectId,
  { snapshotId = null, format = "json" } = {},
  fetchImpl = globalThis.fetch,
) {
  if (!projectId) {
    throw new Error("projectId is required");
  }
  const normalized = String(format || "json").toLowerCase();
  const query = buildQueryString({ snapshotId, format: normalized });
  const url = `${API_BASE}/projects/${encodeURIComponent(projectId)}/security-scan/export${query}`;
  const res = await authAwareFetch(fetchImpl, url, {
    headers: buildAuthHeaders(false),
    credentials: "include",
  });

  if (res.status === 401 && typeof handleUnauthorizedResponse === "function") {
    await handleUnauthorizedResponse().catch((err) => {
      console.error("[securityScan.service] 401 recovery failed:", err);
    });
  }

  if (!res.ok) {
    const errPayload = await res.json().catch(() => ({}));
    const err = new Error(errPayload.message || "Failed to export security scan report");
    err.status = res.status;
    throw err;
  }

  const content = await res.text();
  const ext = normalized === "markdown" ? "md" : normalized;
  const filename = parseDownloadFilename(
    res.headers?.get?.("content-disposition"),
    `covai-security-${projectId}.${ext}`,
  );

  return {
    content,
    contentType: res.headers?.get?.("content-type") || "text/plain; charset=utf-8",
    filename,
  };
}

export async function cancelSecurityScanJobApi(
  projectId,
  jobId,
  fetchImpl = globalThis.fetch,
) {
  if (!projectId || !jobId) {
    throw new Error("projectId and jobId are required");
  }
  const url = `${API_BASE}/projects/${encodeURIComponent(projectId)}/security-scan/jobs/${encodeURIComponent(jobId)}/cancel`;
  const res = await authAwareFetch(fetchImpl, url, {
    method: "POST",
    headers: buildAuthHeaders(true),
    credentials: "include",
    body: JSON.stringify({}),
  });
  const payload = await parseJsonResponse(res, "Failed to cancel security scan");
  return payload.data;
}

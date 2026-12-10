import {
  API_BASE,
  authAwareFetch,
  getAccessToken,
  handleUnauthorizedResponse,
} from "../lib/authSession.js";

const buildAuthHeaders = () => {
  const token = getAccessToken();
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    "Content-Type": "application/json",
  };
};

async function parseJsonResponse(res, fallbackMessage) {
  if (res.status === 401) {
    await handleUnauthorizedResponse();
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || fallbackMessage);
    err.status = res.status;
    throw err;
  }
  return data;
}

export async function getSecurityScanReportApi(projectId, snapshotId = null) {
  if (!projectId) {
    throw new Error("projectId is required");
  }
  const params = new URLSearchParams();
  if (snapshotId) {
    params.set("snapshotId", snapshotId);
  }
  const query = params.toString();
  const url = `${API_BASE}/projects/${encodeURIComponent(projectId)}/security-scan${query ? `?${query}` : ""}`;

  const res = await authAwareFetch(fetch, url, {
    headers: buildAuthHeaders(),
  });
  const payload = await parseJsonResponse(
    res,
    "Failed to fetch security scan report",
  );
  return payload.data;
}

export async function triggerSecurityScanApi(
  projectId,
  { snapshotId = null, includeAi = true } = {},
) {
  if (!projectId) {
    throw new Error("projectId is required");
  }
  const url = `${API_BASE}/projects/${encodeURIComponent(projectId)}/security-scan`;
  const res = await authAwareFetch(fetch, url, {
    method: "POST",
    headers: buildAuthHeaders(),
    body: JSON.stringify({
      ...(snapshotId ? { snapshotId } : {}),
      includeAi,
    }),
  });
  const payload = await parseJsonResponse(res, "Failed to start security scan");
  return payload.data || payload;
}

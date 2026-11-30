import { editorAwareFetch } from "./editorAwareRequest";
import { API_BASE, getAccessToken, handleUnauthorizedResponse } from "../lib/authSession.js";

function getAuthHeaders() {
  const token = getAccessToken();
  return {
    "Content-Type": "application/json",
    ...(token && { Authorization: `Bearer ${token}` }),
  };
}

// Server answers failures as { error: "..." } (webhook controller), others use { message }.
async function handleResponse(res) {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) {
      await handleUnauthorizedResponse();
    }
    const err = new Error(data.error || data.message || "");
    err.status = res.status;
    throw err;
  }
  return data;
}

/**
 * Enable webhook for a project
 */
export const enableWebhookApi = async (projectId, branch = "main") => {
  const res = await editorAwareFetch(`${API_BASE}/webhook/enable`, {
    method: "POST",
    headers: getAuthHeaders(),
    body: JSON.stringify({ projectId, branch }),
  });
  return handleResponse(res);
};

/**
 * Disable webhook for a project
 */
export const disableWebhookApi = async (projectId) => {
  const res = await editorAwareFetch(`${API_BASE}/webhook/disable`, {
    method: "POST",
    headers: getAuthHeaders(),
    body: JSON.stringify({ projectId }),
  });
  return handleResponse(res);
};

/**
 * Get webhook configuration for a project
 */
export const getWebhookConfigApi = async (projectId) => {
  const res = await editorAwareFetch(
    `${API_BASE}/webhook/config/${encodeURIComponent(projectId)}`,
    { headers: getAuthHeaders() },
  );
  return handleResponse(res);
};

/**
 * Update webhook branch
 */
export const updateWebhookBranchApi = async (projectId, branch) => {
  const res = await editorAwareFetch(`${API_BASE}/webhook/update-branch`, {
    method: "POST",
    headers: getAuthHeaders(),
    body: JSON.stringify({ projectId, branch }),
  });
  return handleResponse(res);
};

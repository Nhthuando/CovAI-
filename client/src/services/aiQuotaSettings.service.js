import {
  API_BASE,
  authAwareFetch,
  getAccessToken,
} from "../lib/authSession.js";

const BASE_URL = API_BASE;

function getAuthToken() {
  return getAccessToken() || "";
}

async function parseQuotaResponse(res, fallbackMessage) {
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(body?.message || fallbackMessage);
    err.status = res.status;
    err.code = body?.code || null;
    err.details = body?.details;
    throw err;
  }
  return body?.data ?? body;
}

export async function getAiQuotasApi() {
  const token = getAuthToken();
  const res = await authAwareFetch(fetch, `${BASE_URL}/settings/ai-quotas`, {
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
  });

  return parseQuotaResponse(res, "Failed to fetch AI quota settings.");
}

export async function resetAiQuotasApi(channelId = null) {
  const token = getAuthToken();
  const res = await authAwareFetch(
    fetch,
    `${BASE_URL}/settings/ai-quotas/reset`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(channelId ? { channelId } : {}),
    },
  );

  return parseQuotaResponse(res, "Failed to reset AI quota counters.");
}

export async function updateAiQuotaLimitApi(channelId, quotaLimit) {
  const token = getAuthToken();
  const res = await authAwareFetch(
    fetch,
    `${BASE_URL}/settings/ai-quotas/limit`,
    {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ channelId, quotaLimit }),
    },
  );

  return parseQuotaResponse(res, "Failed to update quota limit.");
}

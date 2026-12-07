import {
  API_BASE,
  authAwareFetch,
  getAccessToken,
} from "../lib/authSession.js";

const BASE_URL = API_BASE;

function buildAuthHeaders(extra = {}) {
  const token = getAccessToken();
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    "Content-Type": "application/json",
    ...extra,
  };
}

async function parseAdminResponse(res, fallbackMessage) {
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

export async function getAnalyticsDashboardApi() {
  const res = await authAwareFetch(fetch, `${BASE_URL}/analytics/dashboard`, {
    headers: buildAuthHeaders(),
  });
  return parseAdminResponse(res, "Failed to load analytics dashboard.");
}

export async function getAdminUsersApi({
  search = "",
  status = "ALL",
  role = "ALL",
  sort = "newest",
  page = 1,
  limit = 20,
} = {}) {
  const params = new URLSearchParams();
  if (typeof search === "string" && search.trim() !== "") {
    params.set("search", search.trim());
  }
  if (status) {
    params.set("status", String(status));
  }
  if (role && role !== "ALL") {
    params.set("role", String(role));
  }
  if (sort && sort !== "newest") {
    params.set("sort", String(sort));
  }
  params.set("page", String(page));
  params.set("limit", String(limit));

  const res = await authAwareFetch(
    fetch,
    `${BASE_URL}/admin/users?${params.toString()}`,
    {
      headers: buildAuthHeaders(),
    },
  );
  return parseAdminResponse(res, "Failed to load users.");
}

export async function getAdminUserDetailApi(userId) {
  const res = await authAwareFetch(
    fetch,
    `${BASE_URL}/admin/users/${encodeURIComponent(userId)}`,
    {
      headers: buildAuthHeaders(),
    },
  );
  return parseAdminResponse(res, "Failed to load user details.");
}

export async function suspendUserApi(userId, suspended) {
  const res = await authAwareFetch(
    fetch,
    `${BASE_URL}/admin/users/${encodeURIComponent(userId)}/suspend`,
    {
      method: "PATCH",
      headers: buildAuthHeaders(),
      body: JSON.stringify({ suspended: Boolean(suspended) }),
    },
  );
  return parseAdminResponse(res, "Failed to update user suspension status.");
}

export async function unlockUserApi(userId) {
  const res = await authAwareFetch(
    fetch,
    `${BASE_URL}/admin/users/${encodeURIComponent(userId)}/unlock`,
    {
      method: "POST",
      headers: buildAuthHeaders(),
    },
  );
  return parseAdminResponse(res, "Failed to unlock user account.");
}

export async function updateUserRoleApi(userId, systemRole) {
  const res = await authAwareFetch(
    fetch,
    `${BASE_URL}/admin/users/${encodeURIComponent(userId)}/role`,
    {
      method: "PATCH",
      headers: buildAuthHeaders(),
      body: JSON.stringify({ systemRole }),
    },
  );
  return parseAdminResponse(res, "Failed to update user role.");
}

export async function getAdminUserAiUsageApi({
  search = "",
  page = 1,
  limit = 20,
} = {}) {
  const params = new URLSearchParams();
  if (typeof search === "string" && search.trim() !== "") {
    params.set("search", search.trim());
  }
  params.set("page", String(page));
  params.set("limit", String(limit));

  const res = await authAwareFetch(
    fetch,
    `${BASE_URL}/admin/ai-usage?${params.toString()}`,
    {
      headers: buildAuthHeaders(),
    },
  );
  return parseAdminResponse(res, "Failed to load user AI usage.");
}

export async function resetUserAiUsageApi(userId) {
  const res = await authAwareFetch(
    fetch,
    `${BASE_URL}/admin/users/${encodeURIComponent(userId)}/reset-ai-quota`,
    {
      method: "POST",
      headers: buildAuthHeaders(),
    },
  );
  return parseAdminResponse(res, "Failed to reset user AI usage.");
}

export async function grantUserAiTokensApi(userId, payload) {
  const res = await authAwareFetch(
    fetch,
    `${BASE_URL}/admin/users/${encodeURIComponent(userId)}/grant-ai-tokens`,
    {
      method: "POST",
      headers: buildAuthHeaders(),
      body: JSON.stringify(payload || {}),
    },
  );
  return parseAdminResponse(res, "Failed to update user AI token allocation.");
}

export async function updateDefaultDailyAiQuotaApi(dailyLimit) {
  const res = await authAwareFetch(
    fetch,
    `${BASE_URL}/admin/ai-usage/default-limit`,
    {
      method: "PATCH",
      headers: buildAuthHeaders(),
      body: JSON.stringify({ dailyLimit: Number(dailyLimit) }),
    },
  );
  return parseAdminResponse(res, "Failed to update default daily AI quota.");
}

import {
  API_BASE,
  authAwareFetch,
  getAccessToken,
  handleUnauthorizedResponse,
} from "../lib/authSession.js";

export async function getAdminDashboardAnalyticsApi({ topLimit = 10, jobsLimit = 15 } = {}) {
  const token = getAccessToken();
  const params = new URLSearchParams();
  params.set("topLimit", String(topLimit));
  params.set("jobsLimit", String(jobsLimit));

  const res = await authAwareFetch(
    fetch,
    `${API_BASE}/analytics/dashboard?${params.toString()}`,
    {
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "Content-Type": "application/json",
      },
    },
  );

  if (res.status === 401) {
    await handleUnauthorizedResponse();
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || "Failed to load admin analytics");
    err.status = res.status;
    throw err;
  }
  return data.data;
}

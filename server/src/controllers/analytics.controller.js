import * as analyticsService from "../services/analytics.service.js";

export const getDashboardAnalytics = async (req, res) => {
  try {
    const rawTop = Number.parseInt(req.query?.topLimit, 10);
    const rawJobs = Number.parseInt(req.query?.jobsLimit, 10);
    const topLimit = Number.isFinite(rawTop) ? Math.min(50, Math.max(1, rawTop)) : 10;
    const jobsLimit = Number.isFinite(rawJobs) ? Math.min(50, Math.max(1, rawJobs)) : 15;

    const [overview, topUsers, recentJobs, health, charts] = await Promise.all([
      analyticsService.getSystemOverview(),
      analyticsService.getTopAiUsers(topLimit),
      analyticsService.getRecentJobs(jobsLimit),
      analyticsService.getInfrastructureHealth(),
      typeof analyticsService.getAnalyticsCharts === "function"
        ? analyticsService.getAnalyticsCharts(14).catch((err) => {
            console.error("[analytics] Charts query failed:", err);
            return null;
          })
        : Promise.resolve(null),
    ]);

    return res.json({
      success: true,
      data: {
        overview,
        topUsers,
        recentJobs,
        health,
        ...(charts ? { charts } : {}),
      },
    });
  } catch (error) {
    console.error("Dashboard Analytics Error:", error);
    return res.status(500).json({
      success: false,
      message: "Error fetching statistical data",
    });
  }
};
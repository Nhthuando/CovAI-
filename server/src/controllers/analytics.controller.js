import * as analyticsService from "../services/analytics.service.js";

export const getDashboardAnalytics = async (req, res) => {
  try {
    const rawTop = Number.parseInt(req.query?.topLimit, 10);
    const rawJobs = Number.parseInt(req.query?.jobsLimit, 10);
    const topLimit = Number.isFinite(rawTop) ? Math.min(50, Math.max(1, rawTop)) : 10;
    const jobsLimit = Number.isFinite(rawJobs) ? Math.min(50, Math.max(1, rawJobs)) : 15;

    const [overview, topUsers, recentJobs] = await Promise.all([
      analyticsService.getSystemOverview(),
      analyticsService.getTopAiUsers(topLimit),
      analyticsService.getRecentJobs(jobsLimit),
    ]);

    return res.json({
      success: true,
      data: {
        overview,
        topUsers,
        recentJobs,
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
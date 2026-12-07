import * as analyticsService from "../services/analytics.service.js";

export const getDashboardAnalytics = async (req, res) => {
    try {
        const [overview, topUsers, recentJobs, health, charts] = await Promise.all([
            analyticsService.getSystemOverview(),
            analyticsService.getTopAiUsers(5), // Get top 5 users
            analyticsService.getRecentJobs(10), // Get 10 recent jobs
            analyticsService.getInfrastructureHealth(),
            typeof analyticsService.getAnalyticsCharts === "function"
                ? analyticsService.getAnalyticsCharts(14).catch((err) => {
                    console.error("[analytics] Charts query failed:", err);
                    return null;
                })
                : Promise.resolve(null),
        ]);

        res.json({
            success: true,
            data: {
                overview,
                topUsers,
                recentJobs,
                health,
                ...(charts ? { charts } : {}),
            }
        });
    } catch (error) {
        console.error("Dashboard Analytics Error:", error);
        res.status(500).json({
            success: false,
            message: "Error fetching statistical data"
        });
    }
};
import express from "express";
import { getDashboardAnalytics } from "../controllers/analytics.controller.js";
import { authMiddleware } from "../middlewares/auth.middleware.js";
import { adminOnly } from "../middlewares/adminOnly.middleware.js";

const router = express.Router();

// Get Dashboard analytics data (Admin only)
router.get("/dashboard", authMiddleware, adminOnly, getDashboardAnalytics);

export default router;
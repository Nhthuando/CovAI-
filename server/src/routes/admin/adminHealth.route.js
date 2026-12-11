import express from "express";
import { adminHealthController } from "../../controllers/admin/adminHealth.controller.js";
import { requireAdminPermission, requireAdminRoleOnly } from "../../middlewares/adminAuth.middleware.js";
import { ADMIN_PERMISSIONS } from "../../../../shared/adminRoles.js";

const router = express.Router();

// GET /api/admin/health and /api/admin/health/overview -> DB latency, Node memory, temp folder stats
router.get(
  "/",
  requireAdminPermission(ADMIN_PERMISSIONS.VIEW_TELEMETRY),
  adminHealthController.getOverview
);
router.get(
  "/overview",
  requireAdminPermission(ADMIN_PERMISSIONS.VIEW_TELEMETRY),
  adminHealthController.getOverview
);

// POST /api/admin/health/cleanup-temp and /cleanup-storage -> Remove old runner workspace folders (ADMIN only)
router.post(
  "/cleanup-temp",
  requireAdminRoleOnly,
  adminHealthController.cleanupTemp
);
router.post(
  "/cleanup-storage",
  requireAdminRoleOnly,
  adminHealthController.cleanupTemp
);

export default router;

import express from "express";
import { authMiddleware } from "../middlewares/auth.middleware.js";
import { enforceProjectEndpointPolicy } from "../middlewares/projectEndpointPolicy.js";
import {
  runSecurityScan,
  fetchSecurityReport,
  fetchSecurityHistory,
  fetchSecurityRules,
  exportSecurityReport,
  cancelSecurityScan,
} from "../controllers/securityScan.controller.js";

const router = express.Router({ mergeParams: true });

router.use(authMiddleware, enforceProjectEndpointPolicy("security-scan"));

router.get("/", fetchSecurityReport);
router.post("/", runSecurityScan);
router.post("/run", runSecurityScan);
router.get("/history", fetchSecurityHistory);
router.get("/rules", fetchSecurityRules);
router.get("/export", exportSecurityReport);
router.post("/jobs/:jobId/cancel", cancelSecurityScan);

export default router;

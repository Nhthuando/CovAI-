import express from "express";
import { authMiddleware } from "../middlewares/auth.middleware.js";
import { requireAdmin } from "../middlewares/admin.middleware.js";
import {
  getAiQuotas,
  resetAiQuotasEndpoint,
  updateAiQuotaLimitEndpoint,
} from "../controllers/aiQuotaSettings.controller.js";

const router = express.Router();

router.get("/", authMiddleware, getAiQuotas);
router.post("/reset", authMiddleware, requireAdmin, resetAiQuotasEndpoint);
router.patch("/limit", authMiddleware, requireAdmin, updateAiQuotaLimitEndpoint);

export default router;


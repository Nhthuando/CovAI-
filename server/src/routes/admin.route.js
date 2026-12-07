import express from "express";
import { authMiddleware } from "../middlewares/auth.middleware.js";
import {
  requireAdmin,
  requireSuperAdmin,
} from "../middlewares/admin.middleware.js";
import {
  getUsers,
  getUserDetailController,
  suspendUserController,
  unlockUserController,
  updateUserRoleController,
  getAiUsage,
  updateDefaultDailyQuotaController,
  resetUserAiQuotaController,
  grantUserAiTokensController,
} from "../controllers/admin.controller.js";

const router = express.Router();

router.use(authMiddleware, requireAdmin);

router.get("/users", getUsers);
router.get("/users/:userId", getUserDetailController);
router.patch("/users/:userId/suspend", suspendUserController);
router.post("/users/:userId/unlock", unlockUserController);
router.patch("/users/:userId/role", requireSuperAdmin, updateUserRoleController);
router.get("/ai-usage", getAiUsage);
router.patch("/ai-usage/default-limit", updateDefaultDailyQuotaController);
router.post("/users/:userId/reset-ai-quota", resetUserAiQuotaController);
router.post("/users/:userId/grant-ai-tokens", grantUserAiTokensController);

export default router;

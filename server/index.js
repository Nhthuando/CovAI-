import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');

import projectEditorRoutes from './src/routes/projectEditor.route.js';
let attachProjectEditorGateway;
try {
  const mod = await import("./src/realtime/projectEditor.gateway.js");
  attachProjectEditorGateway = mod.attachProjectEditorGateway;
} catch (err) {
  console.warn(
    "[Server] Project editor gateway deferred (run npm install):",
    err.message,
  );
}
import dotenv from "dotenv";
dotenv.config();

import { exec } from "child_process";
try {
  exec('git config --global --add safe.directory "*"', () => {});
} catch (_) {}

import express from "express";
import cors from "cors";
import jwt from "jsonwebtoken";
import { createServer } from "http";
import { Server } from "socket.io";
import {
  AUTH_ERROR_CODES,
  AUTH_MESSAGES,
} from "../shared/authValidation.js";
import {
  checkSocketUserActive,
  refreshSocketAuthTokenWithSuspensionCheck,
  subscribeToUserRoomWithSuspensionCheck,
} from "./src/utils/socketSubscription.js";
import authRoute from "./src/routes/auth.route.js";
import refreshRoute from "./src/routes/refresh.route.js";
import userRoute from "./src/routes/user.route.js";
import cookieParser from "cookie-parser";
import projectRoutes from "./src/routes/project.route.js";
import aiEvaluationRoutes from './src/routes/aiEvaluation.route.js';
import aiAgentRoutes from './src/routes/aiAgent.route.js';
import aiEvaluationGatewayRoutes from './src/routes/aiEvaluationGateway.route.js';
import { reconcileEvaluations } from './src/services/aiEvaluation/runner.service.js';
import projectMemberRoutes from './src/routes/projectMember.route.js';
import projectInvitationRoutes from './src/routes/projectInvitation.route.js';
import { startInvitationDeliveryWorker } from './src/services/invitationDelivery.service.js';
import { sweepOrphanedSystemContainers } from './src/services/systemRuntimeResources.service.js';
import projectEventRoutes from './src/routes/projectEvent.route.js';
import { attachProjectSubscriptions } from './src/services/projectSubscription.service.js';
import { isCollaborationLocalTest } from './src/config/collaborationLocal.js';
import { recoverQueuedProjectOperations } from './src/services/projectOperationRecovery.service.js';
import pipelineRoutes from "./src/routes/pipeline.route.js";
import prisma from "./src/config/prisma.js";
import uploadRoute from "./src/routes/upload.route.js";
import jobRoute from "./src/routes/job.route.js";
import systemAssessmentRoute from "./src/routes/systemAssessment.route.js";
import coverageRoute from "./src/routes/coverage.route.js";
import githubRoute from "./src/routes/github.route.js";
import cyclomaticRoute from "./src/routes/cyclomatic.route.js";
import aiSuggestionRoute from "./src/routes/aiSuggestion.route.js";
import aiTestRoute from "./src/routes/aiTest.route.js";
import fileRoutes from "./src/routes/file.routes.js";
import notificationRoute from "./src/routes/notification.route.js";
import {
  eventDispatcher,
  NOTIFICATION_EVENT,
} from "./src/utils/eventDispatcher.js";
import analyticsRoute from "./src/routes/analytics.route.js";
import codeHygieneRoute from "./src/routes/codeHygiene.route.js";
import fileManagerRoute from "./src/routes/fileManager.route.js";
import webhookRoute from "./src/routes/webhook.route.js";
import reportRoute from "./src/routes/report.route.js";
import gitRoute from "./src/routes/git.route.js";
import snapshotVcsRoute from "./src/routes/snapshotVcs.route.js";
import portfolioRoute from "./src/routes/portfolio.route.js";
import aiQuotaSettingsRoute from "./src/routes/aiQuotaSettings.route.js";
import adminRoute from "./src/routes/admin/index.js";
import { blockAdminOnUserRoutes } from "./src/middlewares/admin.middleware.js";
import { globalLimiter } from "./src/middlewares/rateLimit.middleware.js";
import path from "path";
import { fileURLToPath } from "url";
import "./src/services/queue.service.js";
import "./src/services/codeHygieneJob.service.js";

function buildAllowedCorsOrigins() {
  const configured = process.env.CLIENT_URL || "http://localhost:5173";
  const extra = String(process.env.CORS_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const origins = new Set([
    configured,
    ...extra,
    "http://localhost:5173",
    "http://localhost:5174",
    "http://localhost:4173",
    "http://[::1]:5173",
    "http://[::1]:4173",
    "http://127.0.0.1:5173",
    "http://127.0.0.1:4173",
  ]);
  try {
    const parsed = new URL(configured);
    if (/^https?:$/i.test(parsed.protocol) && !/^(localhost|127\.0\.0\.1|\[::1\])$/i.test(parsed.hostname)) {
      const bareHost = parsed.hostname.replace(/^www\./i, "");
      const portSuffix = parsed.port ? `:${parsed.port}` : "";
      origins.add(`${parsed.protocol}//${bareHost}${portSuffix}`);
      origins.add(`${parsed.protocol}//www.${bareHost}${portSuffix}`);
    }
  } catch {
    // Keep configured string as-is
  }
  return [...origins];
}

const allowedCorsOrigins = buildAllowedCorsOrigins();
const app = express();
const PORT = process.env.PORT || 5000;
const httpServer = createServer(app);
const io = new Server(httpServer, {
  maxHttpBufferSize: 2 * 1024 * 1024 + 65536,
  cors: {
    origin: allowedCorsOrigins,
    credentials: true,
  },
});

// CORS — allow Vite dev server and production domain

app.use(
  cors({
    origin: allowedCorsOrigins,
    credentials: true,
    exposedHeaders: ["Content-Disposition"],
  }),
);

app.use(cookieParser());

app.use((req, res, next) => {
  const start = Date.now();
  res.on("finish", () => {
    const duration = Date.now() - start;
    if (res.statusCode >= 400) {
      console.error(`[HTTP ${res.statusCode}] ${req.method} ${req.originalUrl} (${duration}ms)`);
    } else {
      console.log(`[HTTP ${res.statusCode}] ${req.method} ${req.originalUrl} (${duration}ms)`);
    }
  });
  next();
});

app.use('/api/ai-evaluation-gateway', aiEvaluationGatewayRoutes);
app.set('trust proxy', 1);
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));
app.use("/invitations", (_req, res, next) => {
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
});

// Global rate limiter
app.use(globalLimiter);

app.use("/api/auth", authRoute);
app.use("/api/refresh", refreshRoute);
app.use("/api/users", userRoute);
app.use('/api/ai-agents', blockAdminOnUserRoutes, aiAgentRoutes);
app.use('/api/projects', blockAdminOnUserRoutes, projectEditorRoutes);
app.use('/api/projects', blockAdminOnUserRoutes, projectMemberRoutes);
app.use('/api/projects', blockAdminOnUserRoutes, projectEventRoutes);
app.use('/api/invitations', blockAdminOnUserRoutes, projectInvitationRoutes);
app.get('/api/health', async (_req, res) => {
  try { await prisma.$queryRaw`SELECT 1`; res.json({ success: true }); }
  catch { res.status(503).json({ success: false }); }
});
app.use('/api/projects/:projectId/ai-evaluations', blockAdminOnUserRoutes, aiEvaluationRoutes);
app.use('/api/projects/:projectId/snapshot-vcs', blockAdminOnUserRoutes, snapshotVcsRoute);
app.use('/api/projects/:projectId/vcs/snapshots', blockAdminOnUserRoutes, snapshotVcsRoute);
app.use("/api/projects", blockAdminOnUserRoutes, projectRoutes);
if (process.env.AI_EVALUATION_ENABLED !== 'false') {
  let recoveringEvaluation = false;
  let startupReconciled = false;
  const recover = async () => {
    if (recoveringEvaluation) return;
    recoveringEvaluation = true;
    try {
      await reconcileEvaluations(prisma, { startup: !startupReconciled });
      startupReconciled = true;
    } catch (err) {
      console.error('[Evaluation] Recovery failed; check database and migration status:', err?.message || err);
    } finally {
      recoveringEvaluation = false;
    }
  };
  void recover();
  setInterval(recover, 30000).unref();
}
app.use("/api/pipeline", blockAdminOnUserRoutes, pipelineRoutes);
app.use("/api/upload", blockAdminOnUserRoutes, uploadRoute);
app.use("/api/job", blockAdminOnUserRoutes, jobRoute);
app.use("/api/coverage", blockAdminOnUserRoutes, systemAssessmentRoute);
app.use("/api/coverage", blockAdminOnUserRoutes, coverageRoute);
app.use("/api/github", githubRoute);
app.use("/api/cyclomatic", blockAdminOnUserRoutes, cyclomaticRoute);
app.use("/api/ai-suggestions", blockAdminOnUserRoutes, aiSuggestionRoute);
app.use("/api/ai-tests", blockAdminOnUserRoutes, aiTestRoute);
app.use("/api/files", blockAdminOnUserRoutes, fileRoutes);
app.use("/api/notifications", blockAdminOnUserRoutes, notificationRoute);
app.use("/api/analytics", analyticsRoute);
app.use("/api/code-hygiene", blockAdminOnUserRoutes, codeHygieneRoute);
app.use("/api/file-manager", blockAdminOnUserRoutes, fileManagerRoute);
app.use("/api/git", blockAdminOnUserRoutes, gitRoute);
app.use(
  "/api/projects/:projectId/git",
  blockAdminOnUserRoutes,
  (req, _res, next) => {
    if (req.method === "GET" || req.method === "HEAD") {
      req.query = { ...req.query, projectId: req.params.projectId };
    } else {
      req.body = { ...(req.body || {}), projectId: req.params.projectId };
    }
    next();
  },
  gitRoute,
);
app.use("/api/portfolio", blockAdminOnUserRoutes, portfolioRoute);
app.use("/api/settings/ai-quotas", aiQuotaSettingsRoute);
app.use("/api/reports", blockAdminOnUserRoutes, reportRoute);
app.use("/api/admin", adminRoute);
app.use("/webhook", webhookRoute);
// Same router under /api so the client (same-origin /api proxy) can manage webhooks
app.use("/api/webhook", webhookRoute);

// Centralized API Error Handler
app.use((err, req, res, next) => {
  console.error(`[EXPRESS UNHANDLED ERROR] ${req.method} ${req.originalUrl}:`, err);
  if (res.headersSent) return next(err);
  const status = err.statusCode || err.status || 500;
  res.status(status).json({
    success: false,
    message: err.message || "Internal server error",
    code: err.code,
  });
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// app.use(express.static(path.join(__dirname, "../client/dist")));

// app.get(/.*/, (req, res) => {
//   res.sendFile(path.join(__dirname, "../client/dist/index.html"));
// });

// Socket.IO connection handling
io.use(async (socket, next) => {
  const token = socket.handshake?.auth?.token;
  if (typeof token !== "string" || !token.trim()) {
    return next();
  }
  try {
    const claims = jwt.verify(token, process.env.JWT_SECRET);
    if (claims?.userId) {
      const status = await checkSocketUserActive(claims.userId);
      if (!status.active) {
        if (status.code === AUTH_ERROR_CODES.ACCOUNT_SUSPENDED) {
          return next(
            new Error(`Authentication blocked: ${AUTH_MESSAGES.ACCOUNT_SUSPENDED}`),
          );
        }
        return next(new Error("Authentication required."));
      }
    }
  } catch {
    // Allow handshake to proceed so clients can recover via auth:refresh / auth:expired
  }
  return next();
});

io.on("connection", (socket) => {
  console.log(`[Socket.IO] User connected: ${socket.id}`);

  socket.on("auth:refresh", async (payload, ack) => {
    const res = await refreshSocketAuthTokenWithSuspensionCheck(
      socket,
      payload?.token,
    );
    if (typeof ack === "function") ack(res);
    if (res?.code === AUTH_ERROR_CODES.ACCOUNT_SUSPENDED) {
      setTimeout(() => socket.disconnect(true), 50);
    }
  });

  socket.on("subscribe_notifications", async (userId) => {
    await subscribeToUserRoomWithSuspensionCheck(socket, userId);
  });

  socket.on("disconnect", () => {
    console.log(`[Socket.IO] User disconnected: ${socket.id}`);
  });
});

import { attachAdminGateway } from "./src/realtime/admin.gateway.js";

// Make io available globally for services
global.io = io;
attachProjectSubscriptions(io);
if (typeof attachProjectEditorGateway === "function") {
  attachProjectEditorGateway(io);
}
attachAdminGateway(io);

let unhandledHandlersRegistered = false;
function registerProcessErrorHandlers() {
  if (unhandledHandlersRegistered) return;
  unhandledHandlersRegistered = true;

  process.on("unhandledRejection", (reason) => {
    console.error("[Server] Unhandled promise rejection:", reason);
  });

  process.on("uncaughtException", (err) => {
    console.error("[Server] Uncaught exception:", err);
    const transientCodes = new Set(["ECONNRESET", "EPIPE", "ETIMEDOUT", "ECONNABORTED", "ENOTFOUND"]);
    if (err && transientCodes.has(err.code)) {
      return;
    }
    process.exit(1);
  });
}

async function startServer() {
  registerProcessErrorHandlers();
  try {
    if (
      process.env.COLLABORATION_E2E_ENABLED === "true" &&
      !isCollaborationLocalTest()
    )
      throw new Error(
        "Collaboration E2E profile requires isolated localhost database and non-production mode",
      );
    await prisma.$connect();
    if (process.env.COVAI_USE_DOCKER_DB === 'true') {
      sweepOrphanedSystemContainers()
        .then(r => r.removed.length && console.log('[System Test] Removed', r.removed.length, 'orphaned test container(s)'))
        .catch(error => console.warn('[System Test] Orphan sweep failed:', error.message));
    }
    startInvitationDeliveryWorker();
    const recover = (recoverRunning = false) => recoverQueuedProjectOperations({recoverRunning}).catch(() => console.error('[operations] Queue recovery unavailable; retrying'));
    const recoveryTimer = setInterval(() => recover(false), 30000);
    recoveryTimer.unref();
    void recover(true);
    console.log("Database connected successfully.");

    const host = isCollaborationLocalTest() ? "127.0.0.1" : undefined;
    let listenRetries = 0;
    httpServer.on("error", (err) => {
      if (err?.code === "EADDRINUSE" && listenRetries < 3) {
        listenRetries += 1;
        console.warn(`[Server] Port ${PORT} busy during restart, retrying in 1s (${listenRetries}/3)...`);
        setTimeout(() => {
          httpServer.listen(PORT, host);
        }, 1000);
        return;
      }
      console.error("[Server] HTTP server error:", err);
      process.exit(1);
    });

    httpServer.listen(PORT, host, () => {
      console.log("-----------------------------------------------");
      console.log("CovAI server is running on port: " + PORT);
      console.log("-----------------------------------------------");
    });
  } catch (error) {
    console.error("Failed to connect to the database:", error);
    process.exit(1);
  }
}

startServer();

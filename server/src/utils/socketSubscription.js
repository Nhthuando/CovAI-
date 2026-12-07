import jwt from "jsonwebtoken";
import prisma from "../config/prisma.js";
import {
  AUTH_ERROR_CODES,
  AUTH_MESSAGES,
} from "../../../shared/authValidation.js";

export const refreshSocketAuthToken = (socket, token) => {
  try {
    if (typeof token !== "string" || !token) {
      return { ok: false, code: "AUTH_REQUIRED" };
    }
    const claims = jwt.verify(token, process.env.JWT_SECRET);
    if (!claims?.userId) return { ok: false, code: "AUTH_REQUIRED" };
    socket.data ||= {};
    if (
      socket.data.authenticatedUserId &&
      socket.data.authenticatedUserId !== claims.userId
    ) {
      return { ok: false, code: "AUTH_IDENTITY_MISMATCH" };
    }
    socket.data.authenticatedUserId = claims.userId;
    socket.data.token = token;
    if (socket.handshake?.auth) socket.handshake.auth.token = token;
    return { ok: true, userId: claims.userId };
  } catch {
    return { ok: false, code: "AUTH_REQUIRED" };
  }
};

export const subscribeToUserRoom = (socket, requestedUserId) => {
  try {
    const rawToken = socket?.data?.token || socket?.handshake?.auth?.token;
    const claims = jwt.verify(rawToken, process.env.JWT_SECRET);
    if (!claims.userId || claims.userId !== requestedUserId) return false;
    socket.data ||= {};
    socket.data.authenticatedUserId = claims.userId;
    socket.join(`user:${claims.userId}`);
    return true;
  } catch {
    socket?.emit?.("auth:expired");
    return false;
  }
};

export async function checkSocketUserActive(userId, db = prisma) {
  if (!userId) {
    return { active: false, code: "AUTH_REQUIRED" };
  }
  try {
    if (typeof db?.user?.findUnique !== "function") {
      return { active: true, skipped: true };
    }
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { id: true, isSuspended: true },
    });
    if (!user) {
      return { active: false, code: "AUTH_REQUIRED" };
    }
    if (user.isSuspended === true) {
      return { active: false, code: AUTH_ERROR_CODES.ACCOUNT_SUSPENDED };
    }
    return { active: true };
  } catch (error) {
    if (error?.message === "Prisma client is not initialized") {
      return { active: true, skipped: true };
    }
    console.error(
      "[socketSubscription] DB suspension check failed:",
      error?.message || error,
    );
    return { active: false, code: "AUTH_UNAVAILABLE" };
  }
}

export async function refreshSocketAuthTokenWithSuspensionCheck(
  socket,
  token,
  { db = prisma } = {},
) {
  if (typeof token !== "string" || !token) {
    return { ok: false, code: "AUTH_REQUIRED" };
  }
  let claims;
  try {
    claims = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    return { ok: false, code: "AUTH_REQUIRED" };
  }
  if (!claims?.userId) {
    return { ok: false, code: "AUTH_REQUIRED" };
  }
  if (
    socket?.data?.authenticatedUserId &&
    socket.data.authenticatedUserId !== claims.userId
  ) {
    return { ok: false, code: "AUTH_IDENTITY_MISMATCH" };
  }

  const status = await checkSocketUserActive(claims.userId, db);
  if (!status.active) {
    if (status.code === AUTH_ERROR_CODES.ACCOUNT_SUSPENDED) {
      await socket?.leave?.(`user:${claims.userId}`);
      if (socket?.data) delete socket.data.authenticatedUserId;
      socket?.emit?.("auth:expired", {
        code: AUTH_ERROR_CODES.ACCOUNT_SUSPENDED,
        message: AUTH_MESSAGES.ACCOUNT_SUSPENDED,
      });
      return {
        ok: false,
        code: AUTH_ERROR_CODES.ACCOUNT_SUSPENDED,
        message: AUTH_MESSAGES.ACCOUNT_SUSPENDED,
      };
    }
    return { ok: false, code: status.code || "AUTH_REQUIRED" };
  }

  return refreshSocketAuthToken(socket, token);
}

export async function subscribeToUserRoomWithSuspensionCheck(
  socket,
  requestedUserId,
  { db = prisma } = {},
) {
  let claims;
  try {
    const rawToken = socket?.data?.token || socket?.handshake?.auth?.token;
    claims = jwt.verify(rawToken, process.env.JWT_SECRET);
  } catch {
    socket?.emit?.("auth:expired");
    return false;
  }

  if (!claims?.userId || claims.userId !== requestedUserId) {
    return false;
  }

  const status = await checkSocketUserActive(claims.userId, db);
  if (!status.active) {
    await socket?.leave?.(`user:${claims.userId}`);
    if (socket?.data) delete socket.data.authenticatedUserId;
    socket?.emit?.(
      "auth:expired",
      status.code === AUTH_ERROR_CODES.ACCOUNT_SUSPENDED
        ? {
            code: AUTH_ERROR_CODES.ACCOUNT_SUSPENDED,
            message: AUTH_MESSAGES.ACCOUNT_SUSPENDED,
          }
        : undefined,
    );
    return false;
  }

  return subscribeToUserRoom(socket, requestedUserId);
}

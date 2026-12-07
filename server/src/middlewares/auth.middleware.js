import jwt from "jsonwebtoken";
import dotenv from "dotenv";
import prisma from "../config/prisma.js";
import { normalizeAuthProvider } from "../../../shared/versionControlMode.js";
import {
  AUTH_ERROR_CODES,
  AUTH_MESSAGES,
} from "../../../shared/authValidation.js";
import { resolveEffectiveAdminFlags } from "./admin.middleware.js";

dotenv.config();

export const authMiddleware = async (req, res, next) => {
  let decode;
  try {
    const tokenQuery = req.query?.token ? `Bearer ${req.query.token}` : null;
    const bearerToken =
      req.header("authorization") || req.header("Authorization") || tokenQuery;
    if (!bearerToken) {
      return res.status(401).json({ message: "Token not found!" });
    }

    const match = bearerToken.match(/^Bearer\s+(.+)$/i);
    if (!match) {
      return res.status(401).json({ message: "Invalid token!" });
    }

    const token = match[1];
    if (!token) {
      return res.status(401).json({ message: "Token not found!" });
    }

    const jwtsecret = process.env.JWT_SECRET;
    if (!jwtsecret) {
      return res.status(500).json({ message: "JWT_SECRET not found!" });
    }

    decode = jwt.verify(token, jwtsecret);
  } catch (error) {
    console.error("[authMiddleware]", error?.message || error);

    if (error?.name === "TokenExpiredError") {
      return res
        .status(401)
        .json({ message: "Token expired! Please login again." });
    }

    return res.status(401).json({
      message: "Invalid token!",
    });
  }

  const { userId: id, userName: name, userEmail: email } = decode;
  const authProvider = normalizeAuthProvider(decode.authProvider);

  let dbUser = null;
  try {
    if (typeof prisma?.user?.findUnique === "function") {
      dbUser = await prisma.user.findUnique({
        where: { id },
        select: {
          id: true,
          email: true,
          name: true,
          systemRole: true,
          isSuspended: true,
        },
      });
    }
  } catch (dbError) {
    console.error(
      "[authMiddleware] DB lookup failed:",
      dbError?.message || dbError,
    );
    return res.status(503).json({
      success: false,
      code: "AUTH_UNAVAILABLE",
      message: "Authentication service temporarily unavailable.",
    });
  }

  if (dbUser?.isSuspended === true) {
    return res.status(403).json({
      success: false,
      code: AUTH_ERROR_CODES.ACCOUNT_SUSPENDED,
      message: AUTH_MESSAGES.ACCOUNT_SUSPENDED,
    });
  }

  const resolvedEmail = dbUser?.email ?? email;
  const adminFlags = resolveEffectiveAdminFlags({
    systemRole: dbUser?.systemRole ?? decode.systemRole,
    email: resolvedEmail,
  });

  req.user = {
    id,
    name: dbUser?.name ?? name,
    email: resolvedEmail,
    authProvider,
    systemRole: adminFlags.systemRole,
    isAdmin: adminFlags.isAdmin,
    isSuperAdmin: adminFlags.isSuperAdmin,
    isSuspended: Boolean(dbUser?.isSuspended),
  };

  return next();
};

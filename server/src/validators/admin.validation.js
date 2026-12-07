import { z } from "zod";
import {
  ASSIGNABLE_SYSTEM_ROLES,
  SYSTEM_ROLE_VALUES,
} from "../../../shared/systemRoles.js";
import { GEMINI_CHANNELS } from "../services/geminiTokenTracker.service.js";

export const VALID_GEMINI_CHANNEL_IDS = Object.freeze(
  GEMINI_CHANNELS.map((channel) => channel.channelId),
);

export const ADMIN_USER_STATUS_FILTERS = Object.freeze([
  "ALL",
  "ACTIVE",
  "SUSPENDED",
  "LOCKED",
]);

export const ADMIN_USER_ROLE_FILTERS = Object.freeze([
  "ALL",
  ...SYSTEM_ROLE_VALUES,
]);

export const ADMIN_USER_SORT_OPTIONS = Object.freeze([
  "newest",
  "oldest",
  "ai_tokens",
  "ai_usage",
  "name",
]);

const makeIntQuerySchema = ({ defaultValue, min = 1, max }) => {
  const base =
    max !== undefined
      ? z.coerce.number().int().min(min).max(max).default(defaultValue)
      : z.coerce.number().int().min(min).default(defaultValue);

  return z.preprocess((val) => {
    if (val === undefined) return undefined;
    if (typeof val === "boolean" || Array.isArray(val) || val === null) {
      return NaN;
    }
    if (typeof val === "string" && val.trim() === "") {
      return NaN;
    }
    return val;
  }, base);
};

const adminUserStatusSchema = z.preprocess((val) => {
  if (val === undefined || val === null) return undefined;
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed === "" ? undefined : trimmed.toUpperCase();
  }
  return val;
}, z.enum(ADMIN_USER_STATUS_FILTERS).default("ALL"));

const adminUserRoleSchema = z.preprocess((val) => {
  if (val === undefined || val === null) return undefined;
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed === "" ? undefined : trimmed.toUpperCase();
  }
  return val;
}, z.enum(ADMIN_USER_ROLE_FILTERS).default("ALL"));

const adminUserSortSchema = z.preprocess((val) => {
  if (val === undefined || val === null) return undefined;
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed === "" ? undefined : trimmed.toLowerCase();
  }
  return val;
}, z.enum(ADMIN_USER_SORT_OPTIONS).default("newest"));

export const adminUsersQuerySchema = z.object({
  search: z.string().trim().max(200).optional().default(""),
  status: adminUserStatusSchema,
  role: adminUserRoleSchema,
  sort: adminUserSortSchema,
  page: makeIntQuerySchema({ defaultValue: 1, min: 1 }),
  limit: makeIntQuerySchema({ defaultValue: 20, min: 1, max: 100 }),
});

export const adminAiUsageQuerySchema = z.object({
  search: z.string().trim().max(200).optional().default(""),
  page: makeIntQuerySchema({ defaultValue: 1, min: 1 }),
  limit: makeIntQuerySchema({ defaultValue: 20, min: 1, max: 100 }),
});

export const suspendUserSchema = z.object({
  suspended: z.boolean(),
});

export const changeUserRoleSchema = z.object({
  systemRole: z.enum(ASSIGNABLE_SYSTEM_ROLES),
});

export const grantUserAiTokensSchema = z
  .object({
    mode: z.enum(["ADD", "SET"]).default("ADD"),
    tokenAmount: z.number().int().min(0).max(100_000_000).optional(),
    dailyRequestLimit: z
      .number()
      .int()
      .min(1, "dailyRequestLimit must be between 1 and 100,000.")
      .max(100_000, "dailyRequestLimit must be between 1 and 100,000.")
      .nullable()
      .optional(),
    note: z.string().trim().max(300).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.mode === "ADD") {
      if (val.tokenAmount === undefined || val.tokenAmount < 1_000 || val.tokenAmount > 50_000_000) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["tokenAmount"],
          message: "tokenAmount must be an integer between 1,000 and 50,000,000 when granting tokens.",
        });
      }
    } else if (val.tokenAmount === undefined && val.dailyRequestLimit === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["tokenAmount"],
        message: "Provide tokenAmount and/or dailyRequestLimit when updating user quota.",
      });
    }
  });

export const updateDefaultDailyQuotaSchema = z.object({
  dailyLimit: z.number().int().min(1).max(100_000),
});

const finiteQuotaLimitSchema = z.preprocess((val) => {
  if (
    val === null ||
    val === undefined ||
    typeof val === "boolean" ||
    Array.isArray(val) ||
    typeof val === "object"
  ) {
    return NaN;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return NaN;
    return Number(trimmed);
  }
  if (typeof val === "number") {
    return val;
  }
  return NaN;
}, z.number().finite().min(10_000).max(100_000_000));

export const quotaLimitSchema = z.object({
  channelId: z.enum(VALID_GEMINI_CHANNEL_IDS),
  quotaLimit: finiteQuotaLimitSchema,
});

export const quotaResetSchema = z.object({
  channelId: z.enum(VALID_GEMINI_CHANNEL_IDS).nullable().optional(),
});

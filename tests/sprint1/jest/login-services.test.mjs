import { createRequire } from "node:module";
import { afterEach, beforeEach, expect, jest, test } from "@jest/globals";
import { uniqueEmail } from "../../helpers/net.mjs";

const requireFromServer = createRequire(new URL("../../../server/package.json", import.meta.url));
const bcrypt = requireFromServer("bcryptjs");
const user = { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() };
const logger = { warn: jest.fn(), info: jest.fn(), error: jest.fn() };

jest.unstable_mockModule("../../../server/src/config/prisma.js", () => ({
  default: { user },
}));
jest.unstable_mockModule("../../../server/src/utils/logger.js", () => ({ default: logger }));

const { login } = await import("../../../server/src/services/auth.service.js");
const { encryptGithubTokenStrict, handleGithubLoginCallback } =
  await import("../../../server/src/services/githubOAuth.service.js");
const { logAuthSecurityEvent } = await import("../../../server/src/utils/authSecurityLogger.js");
const { ServiceError } = await import("../../../server/src/utils/serviceError.js");

beforeEach(() => {
  jest.resetAllMocks();
  jest.replaceProperty(process, "env", {
    ...process.env,
    JWT_SECRET: "qa-access-signing-key",
    JWT_REFRESH_SECRET: "qa-refresh-signing-key",
    JWT_ACCESS_EXPIRES_IN: "15m",
    JWT_REFRESH_EXPIRES_IN: "30d",
    ENCRYPTION_KEY: "ab".repeat(32),
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

function githubResponses({ id, login: githubLogin, email }) {
  const responses = new Map([
    ["https://github.com/login/oauth/access_token", { access_token: "qa-provider-token", scope: "repo read:user user:email" }],
    ["https://api.github.com/user", { id, login: githubLogin }],
    ["https://api.github.com/user/emails", [{ email, primary: true, verified: true }]],
  ]);

  return {
    fetchImpl: async (url) => {
      if (!responses.has(url)) throw new Error(`Unexpected mocked GitHub URL: ${url}`);
      return { ok: true, json: async () => responses.get(url) };
    },
  };
}

test("TC_LOG_10 a correct password is accepted at the 15-minute lockout boundary", async () => {
  const email = uniqueEmail("log10");
  const password = "password123";
  const lockedUntil = new Date("2026-01-01T12:00:00Z");
  lockedUntil.setUTCMinutes(lockedUntil.getUTCMinutes() + 15);
  user.findUnique.mockResolvedValueOnce({
    id: "qa-locked-user",
    email,
    name: "Login Fixture",
    passwordHash: await bcrypt.hash(password, 10),
    failedLoginAttempts: 5,
    lockedUntil,
  }).mockResolvedValueOnce({ refreshToken: null });
  user.update.mockResolvedValue({ id: "qa-locked-user" });

  await expect(login(email, password, {
    now: () => new Date("2026-01-01T12:15:00Z"),
  })).resolves.toMatchObject({ message: "Login successful!" });
});

test("TC_LOG_13 first-time GitHub sign-in creates a user with the normalized verified email", async () => {
  const email = "QA-CovAI-New@example.com";
  user.findUnique.mockResolvedValue(null);
  user.create.mockImplementation(async ({ data }) => ({ id: "qa-github-created", ...data }));
  user.update.mockResolvedValue({ id: "qa-github-created" });

  await handleGithubLoginCallback({
    code: "qa-new-code",
    deps: githubResponses({ id: 70001, login: "qa-covai-new", email }),
  });
  expect(user.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ email: "qa-covai-new@example.com" }),
  }));
});

test("TC_LOG_21 strict GitHub token encryption rejects invalid configuration", () => {
  for (const key of [undefined, "bad-key"]) {
    if (key === undefined) {
      delete process.env.ENCRYPTION_KEY;
    } else {
      process.env.ENCRYPTION_KEY = key;
    }

    let error;
    try {
      encryptGithubTokenStrict("qa-provider-token");
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ServiceError);
    expect(error).toMatchObject({ statusCode: 500, code: "ENCRYPTION_CONFIG_ERROR" });
  }
});

test("TC_LOG_22 GitHub sign-in rejects an email linked to a different GitHub ID", async () => {
  const email = uniqueEmail("log22");
  user.findUnique.mockImplementation(async ({ where }) =>
    where.email === email ? { id: "qa-existing-user", email, githubUserId: "70001" } : null,
  );

  await expect(handleGithubLoginCallback({
    code: "qa-conflict-code",
    deps: githubResponses({ id: 70002, login: "qa-covai-conflict", email }),
  })).rejects.toMatchObject({
    statusCode: 409,
    code: "EMAIL_ALREADY_LINKED_TO_OTHER_GITHUB",
  });
});

test("TC_LOG_25 login security logging sanitizes credential metadata", () => {
  logAuthSecurityEvent("LOGIN_FAILED", {
    email: "ph qa-auto fixture@gmail.com",
    password: "WrongPassword123!",
    oauthToken: "qa-token",
    stack: "qa-stack",
  });

  const [[line]] = logger.warn.mock.calls;
  const prefix = "[AUTH_SECURITY] ";
  expect(line.startsWith(prefix)).toBe(true);
  const { timestamp, ...entry } = JSON.parse(line.slice(prefix.length));
  expect(entry).toEqual({
    category: "AUTH_SECURITY",
    event: "LOGIN_FAILED",
    emailMasked: "ph***@gmail.com",
  });
});

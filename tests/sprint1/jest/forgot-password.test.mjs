import { afterEach, beforeEach, expect, jest, test } from "@jest/globals";
import { uniqueEmail } from "../../helpers/net.mjs";

const user = { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() };
const sendEmail = jest.fn();
jest.unstable_mockModule("../../../server/src/config/prisma.js", () => ({ default: { user } }));
jest.unstable_mockModule("../../../server/src/utils/sendEmail.js", () => ({ sendEmail }));
jest.unstable_mockModule("../../../server/src/utils/logger.js", () => ({
  default: { error: jest.fn() },
}));

const { forgotPassword, resetPassword } = await import(
  "../../../server/src/controllers/forgotPassword.controller.js"
);
const issuedAt = new Date("2030-01-01T12:00:00Z");
const confirmation = { message: "Password reset link has been sent, please check your email!" };

beforeEach(() => {
  jest.resetAllMocks();
  jest.useFakeTimers({ now: issuedAt });
  sendEmail.mockResolvedValue(undefined);
});

afterEach(() => {
  jest.useRealTimers();
});

function fixture(tag) {
  const row = {
    id: "qa-recovery-user",
    name: "Recovery Fixture",
    email: uniqueEmail(tag),
    passwordResetToken: null,
    passwordResetExpires: null,
  };
  user.findUnique.mockImplementation(async ({ where }) => where.email === row.email ? { ...row } : null);
  user.update.mockImplementation(async ({ data }) => {
    Object.assign(row, data);
    return { id: row.id };
  });
  return row;
}

async function callController(handler, req) {
  const response = {};
  const res = {
    status(code) {
      response.status = code;
      return this;
    },
    json(body) {
      response.body = body;
      return this;
    },
  };
  await handler(req, res);
  return response;
}

function requestReset(email) {
  return callController(forgotPassword, { body: { email } });
}

function resetLink(html) {
  return html.match(/<a href="([^"]+)"[^>]*>\s*Reset Password\s*<\/a>/)?.[1];
}

test("TC_FP_01 the reset email contains the specified password reset link", async () => {
  const { email } = fixture("fp01");
  const previousClientUrl = process.env.CLIENT_URL;
  process.env.CLIENT_URL = "http://localhost:5173";
  try {
    expect((await requestReset(email)).status).toBe(200);
    const [{ subject, html }] = sendEmail.mock.calls[0];
    expect(subject).toBe("RESET PASSWORD | CovAI Service");
    expect(resetLink(html)).toMatch(/^http:\/\/localhost:5173\/reset-password\?token=[a-f0-9]{64}$/);
  } finally {
    if (previousClientUrl === undefined) delete process.env.CLIENT_URL;
    else process.env.CLIENT_URL = previousClientUrl;
  }
});

test("TC_FP_05 another link requested after 30 seconds is rejected", async () => {
  const { email } = fixture("fp05");
  expect((await requestReset(email)).status).toBe(200);
  jest.advanceTimersByTime(30_000);

  expect(await requestReset(email)).toEqual({
    status: 429,
    body: { message: "Please wait for previous link to expire (1 minute) before requesting again." },
  });
});

test("TC_FP_06 a new link is accepted exactly 60 seconds after issuance", async () => {
  const { email } = fixture("fp06");
  expect((await requestReset(email)).status).toBe(200);
  jest.advanceTimersByTime(60_000);

  expect(await requestReset(email)).toEqual({ status: 200, body: confirmation });
});

test("TC_FP_07 a reset token is rejected at its 60-second expiry", async () => {
  const row = fixture("fp07");
  expect((await requestReset(row.email)).status).toBe(200);
  const [{ html }] = sendEmail.mock.calls[0];
  const token = new URL(resetLink(html)).searchParams.get("token");

  user.findFirst.mockImplementation(async ({ where }) => {
    expect(where.passwordResetToken).toBe(row.passwordResetToken);
    expect(where.passwordResetExpires).toEqual({ gt: new Date() });
    return row.passwordResetExpires > where.passwordResetExpires.gt ? { id: row.id } : null;
  });

  jest.advanceTimersByTime(60_000);
  const response = await callController(resetPassword, {
    params: { token },
    body: { newPassword: "NewPass123" },
  });
  expect(response).toEqual({ status: 400, body: { message: "Invalid or expired token" } });
});

test("TC_FP_08 failed email delivery returns the expected error", async () => {
  const { email } = fixture("fp08");
  sendEmail.mockRejectedValueOnce(new Error("SMTP unavailable"));
  expect(await requestReset(email)).toEqual({
    status: 500,
    body: { message: "Error sending email, please try again." },
  });
});

test("TC_FP_09 recovery normalizes the email recipient", async () => {
  const { email } = fixture("fp09");
  expect((await requestReset(` ${email.toUpperCase()} `)).status).toBe(200);
  expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ email }));
});

test("TC_FP_15 recovery can be retried immediately after email delivery fails", async () => {
  const { email } = fixture("fp15");
  sendEmail.mockRejectedValueOnce(new Error("SMTP unavailable"));

  expect((await requestReset(email)).status).toBe(500);
  expect(await requestReset(email)).toEqual({ status: 200, body: confirmation });
});

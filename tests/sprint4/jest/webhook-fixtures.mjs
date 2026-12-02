import { jest } from "@jest/globals";
import { webhookHeaders } from "../fixtures.mjs";

export function push(owner, repo, sha, branch = "main") {
  return {
    repository: { owner: { login: owner }, name: repo, html_url: "https://github.com/" + owner + "/" + repo },
    ref: "refs/heads/" + branch, head_commit: { id: sha },
  };
}

export function request(body, secret, event = "push", delivery) {
  const rawBody = JSON.stringify(body);
  const headers = Object.fromEntries(Object.entries(webhookHeaders(rawBody, secret, event, delivery))
    .map(([name, value]) => [name.toLowerCase(), value]));
  return { body, rawBody, headers };
}

export async function invoke(handler, req) {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  await handler(req, res);
  return [res.status.mock.calls[0]?.[0], res.json.mock.calls[0]?.[0]];
}

export function webhookDb() {
  const db = {
    user: { findFirst: jest.fn(), findUnique: jest.fn() },
    project: { findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn() },
    projectSnapshot: { findFirst: jest.fn(), create: jest.fn() },
    projectOperation: { findMany: jest.fn() },
  };
  jest.unstable_mockModule("../../../server/src/config/prisma.js", () => ({ default: db }));
  return db;
}

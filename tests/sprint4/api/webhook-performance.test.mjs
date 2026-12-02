import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { once } from "node:events";
import { createServer } from "node:http";
import supertest from "supertest";
import { uniqueIp } from "../../helpers/net.mjs";
import { mockGemini } from "../../helpers/sprint3-jest.mjs";
import { projectFixture, webhookHeaders } from "../fixtures.mjs";

const fixture = projectFixture("s4-webhook-perf");
const origin = new URL(process.env.API_URL).origin;
let secret;

beforeAll(async () => {
  await fixture.start();
  const response = await fixture.client.post("/webhook/enable").send({ projectId: fixture.project.id, branch: "main" });
  expect(response.status).toBe(200);
  expect(response.body.secret).toEqual(expect.any(String));
  secret = response.body.secret;
}, 240_000);

afterAll(() => fixture.dispose(), 240_000);

test("TC_PERF_WH_05 rejects truncated signed webhook JSON", async () => {
  const body = '{"repository":';
  const response = await supertest(origin).post("/webhook/github").type("application/json")
    .set(webhookHeaders(body, secret, "push")).send(body);
  expect(response.status).toBe(400);
});

test("TC_PERF_WH_10 rejects the 3001st signed ping in a fresh IP bucket", async () => {
  // Use the production limiter and receiver on a dedicated loopback listener.
  process.env.COVAI_WORKER_ENABLED = "false";
  mockGemini();
  const { default: express } = await import("express");
  const { globalLimiter } = await import("../../../server/src/middlewares/rateLimit.middleware.js");
  const { default: webhookRoute } = await import("../../../server/src/routes/webhook.route.js");
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "50mb" }));
  app.use(globalLimiter);
  app.use("/webhook", webhookRoute);
  const server = createServer(app);
  const ip = uniqueIp();
  const body = "{}";
  const ping = async () => {
    const response = await fetch("http://127.0.0.1:" + server.address().port + "/webhook/github", {
      method: "POST",
      headers: { ...webhookHeaders(body, secret, "ping"), "Content-Type": "application/octet-stream", "X-Forwarded-For": ip },
      body, signal: AbortSignal.timeout(15_000),
    });
    return { status: response.status, body: await response.json() };
  };
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    for (let sent = 0; sent < 2999; sent += 10) {
      await Promise.all(Array.from({ length: Math.min(10, 2999 - sent) }, ping));
    }
    expect((await ping()).status).toBe(200);
    expect(await ping()).toEqual({
      status: 429, body: { success: false, message: "Too many requests, please try again in 15 minutes." },
    });
  } finally {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }
}, 240_000);

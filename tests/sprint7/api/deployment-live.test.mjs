import { createConnection } from "node:net";
import { beforeAll, describe, expect, test } from "@jest/globals";
import { api, loginUser, setCookie } from "../../helpers/api.mjs";
import { createTestUser } from "../../helpers/fixtures.mjs";
import supertest from "supertest";

const live = new URL(process.env.LIVE_URL);
const get = (path) => fetch(new URL(path, live), { redirect: "manual" });

test("TC_DVT_01 redirects public HTTP to HTTPS", async () => {
  const http = new URL("/", live);
  http.protocol = "http:";
  const response = await fetch(http, { redirect: "manual" });
  expect([301, 308]).toContain(response.status);
  expect(response.headers.get("location")).toBe(new URL("/", live).href);
});

test("TC_DVT_02 serves the SPA document at both deep links", async () => {
  for (const path of ["/login", "/projects"]) {
    const response = await get(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/html\b/i);
    expect(await response.text()).toContain("<title>CovAI - Test Coverage Analysis</title>");
  }
});

test("TC_DVT_05 proxies health to the API", async () => {
  const response = await get("/api/health");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toMatch(/^application\/json\b/i);
  expect(await response.json()).toEqual({ success: true });
});

test("TC_DVT_06 isolates TCP port 5000 from the public network", async () => {
  const outcome = await new Promise((resolve, reject) => {
    const socket = createConnection({ host: live.hostname, port: 5000 });
    socket.setTimeout(3000);
    socket.once("connect", () => { socket.destroy(); resolve("open"); });
    socket.once("timeout", () => { socket.destroy(); resolve("timeout"); });
    socket.once("error", ({ code }) => {
      if (code === "ECONNREFUSED" || code === "ETIMEDOUT") {
        resolve(code === "ECONNREFUSED" ? "closed" : "timeout");
      } else {
        reject(new Error(`Public TCP probe failed: ${code}`));
      }
    });
  });
  expect(["closed", "timeout"]).toContain(outcome);
});

test("TC_DVT_07 does not disclose configuration files", async () => {
  const marker = /^[ \t]*(?:JWT_SECRET|JWT_REFRESH_SECRET|DATABASE_URL|GEMINI_[A-Z0-9_]*_API_KEY)[ \t]*=|\[core\]/im;
  for (const path of ["/.env", "/.git/config", "/api/.env"]) {
    const response = await get(path);
    expect({ path, disclosed: marker.test(await response.text()) }).toEqual({ path, disclosed: false });
  }
});

test("TC_DVT_08 returns the Express default 404 for an unknown API path", async () => {
  const path = "/api/nonexistent-dvt-check";
  const response = await get(path);
  expect(response.status).toBe(404);
  expect(response.headers.get("content-type")).toMatch(/^text\/html\b/i);
  expect(await response.text()).toContain(`Cannot GET ${path}`);
});

test("TC_DVT_09 rejects protected reads without a token", async () => {
  for (const path of ["/api/projects", "/api/users/me"]) {
    const response = await get(path);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ message: "Token not found!" });
  }
});

test("TC_DVT_10 sets a secure refresh cookie on live demo login", async () => {
  const response = await supertest(live.origin).post("/api/auth/login")
    .set("Origin", live.origin)
    .send({ email: process.env.taikhoan_covaitech, password: process.env.matkhau_covaitech });
  expect(response.status).toBe(200);
  const attributes = setCookie(response, "refreshToken")?.split(/;\s*/).slice(1) ?? [];
  expect(attributes).toEqual(expect.arrayContaining([
    "HttpOnly", "Secure", "SameSite=Lax", "Path=/", "Max-Age=2592000",
  ]));
});

test("TC_DVT_11 rejects an unregistered email on the local API", async () => {
  const response = await api().post("/auth/login")
    .send({ email: "dvt-no-account-7@example.com", password: "DvtWrongPass2026!" });
  expect(response.status).toBe(401);
  expect(response.body).toEqual({
    success: false, code: "INVALID_CREDENTIALS", message: "Incorrect email or password",
  });
});

describe("local session and webhook checks", () => {
  let user;
  beforeAll(async () => { user = await createTestUser("s7-refresh"); });

  test("TC_DVT_20 renews access with the refresh cookie alone", async () => {
    const session = await loginUser(user);
    expect(session.status).toBe(200);
    expect(typeof session.refreshCookie).toBe("string");
    const response = await api().post("/refresh").set("Cookie", session.refreshCookie);
    expect(response.status).toBe(200);
    expect(response.body.accessToken).toEqual(expect.stringMatching(/\S/));
  });

  test("TC_DVT_22 rejects the unsigned GitHub webhook", async () => {
    const response = await api().post("/webhook/github")
      .set("X-GitHub-Event", "push").set("Content-Length", "0");
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: "Missing webhook signature" });
  });
});

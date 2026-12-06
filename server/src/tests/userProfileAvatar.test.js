import { jest } from "@jest/globals";
import express from "express";
import cookieParser from "cookie-parser";
import jwt from "jsonwebtoken";
import request from "supertest";
import { createAuthTestDatabase } from "./helpers/authTestDatabase.js";

jest.setTimeout(30000);
const testDb = await createAuthTestDatabase();

jest.unstable_mockModule("../config/prisma.js", () => ({
  default: testDb.db,
}));

let userRoute;
let AUTH_PROVIDERS;

try {
  ({ default: userRoute } = await import("../routes/user.route.js"));
  ({ AUTH_PROVIDERS } = await import("../../../shared/versionControlMode.js"));
} catch (error) {
  await testDb.close().catch(() => {});
  throw error;
}

const VALID_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAI0lEQVR42u3BAQ0AAADCoPdPbQ8HFAAAAAAAAAAAAAAAAAAA8G4wQAABr8S9sAAAAABJRU5ErkJggg==";

function makeJwt(user) {
  return jwt.sign(
    {
      userId: user.id,
      userEmail: user.email,
      userName: user.name,
      authProvider: AUTH_PROVIDERS.EMAIL,
    },
    process.env.JWT_SECRET,
    { expiresIn: "15m" },
  );
}

function buildApp() {
  const app = express();
  app.use(express.json({ limit: "5mb" }));
  app.use(cookieParser());
  app.use("/api/users", userRoute);
  return app;
}

describe("User Profile Avatar Persistence (TC_PROF_03 & TC_PROF_04)", () => {
  const origJwt = process.env.JWT_SECRET;
  let app;
  let user;
  let token;

  beforeAll(() => {
    process.env.JWT_SECRET =
      process.env.JWT_SECRET || "user-profile-avatar-test-secret-32chars";
    app = buildApp();
  });

  beforeEach(async () => {
    await testDb.db.user.deleteMany();
    user = await testDb.db.user.create({
      data: {
        name: "Dinh Nguyen",
        email: "dinh.avatar@covai.test",
        passwordHash: "hashed-password",
      },
    });
    token = makeJwt(user);
  });

  afterAll(async () => {
    await testDb.close();
    process.env.JWT_SECRET = origJwt;
  });

  test("TC_PROF_03: saving PNG data URL persists across subsequent GET /api/users/me reloads with no-store header", async () => {
    const patchRes = await request(app)
      .patch("/api/users/me")
      .set("Authorization", `Bearer ${token}`)
      .send({
        name: "Dinh Nguyen",
        jobTitle: "QA Engineer",
        bio: "Automation testing",
        avatarUrl: VALID_PNG_DATA_URL,
      });

    expect(patchRes.status).toBe(200);
    expect(patchRes.body.user.avatarUrl).toBe(VALID_PNG_DATA_URL);

    const reloadRes = await request(app)
      .get("/api/users/me")
      .set("Authorization", `Bearer ${token}`);

    expect(reloadRes.status).toBe(200);
    expect(reloadRes.headers["cache-control"]).toBe("no-store");
    expect(reloadRes.body.name).toBe("Dinh Nguyen");
    expect(reloadRes.body.avatarUrl).toBe(VALID_PNG_DATA_URL);
  });

  test("TC_PROF_04: clearing avatar with empty string normalizes to null in DB and persists after reload", async () => {
    await request(app)
      .patch("/api/users/me")
      .set("Authorization", `Bearer ${token}`)
      .send({
        name: "Dinh Nguyen",
        avatarUrl: VALID_PNG_DATA_URL,
      })
      .expect(200);

    const clearRes = await request(app)
      .patch("/api/users/me")
      .set("Authorization", `Bearer ${token}`)
      .send({
        name: "Dinh Nguyen",
        avatarUrl: "",
      });

    expect(clearRes.status).toBe(200);
    expect(clearRes.body.user.avatarUrl).toBeNull();

    const reloadRes = await request(app)
      .get("/api/users/me")
      .set("Authorization", `Bearer ${token}`);

    expect(reloadRes.status).toBe(200);
    expect(reloadRes.headers["cache-control"]).toBe("no-store");
    expect(reloadRes.body.avatarUrl).toBeNull();
  });

  test("invalid avatarUrl is rejected with 400 and does not overwrite existing saved avatar", async () => {
    await request(app)
      .patch("/api/users/me")
      .set("Authorization", `Bearer ${token}`)
      .send({
        name: "Dinh Nguyen",
        avatarUrl: VALID_PNG_DATA_URL,
      })
      .expect(200);

    const invalidRes = await request(app)
      .patch("/api/users/me")
      .set("Authorization", `Bearer ${token}`)
      .send({
        name: "Dinh Nguyen",
        avatarUrl: "not-a-valid-url-or-data-uri",
      });

    expect(invalidRes.status).toBe(400);
    expect(invalidRes.body.error?.avatarUrl?.length).toBeGreaterThan(0);

    const reloadRes = await request(app)
      .get("/api/users/me")
      .set("Authorization", `Bearer ${token}`)
      .expect(200);

    expect(reloadRes.body.avatarUrl).toBe(VALID_PNG_DATA_URL);
  });
});

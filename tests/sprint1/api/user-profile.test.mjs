import { expect, test } from "@jest/globals";
import { api, authHeader } from "../../helpers/api.mjs";
import { createTestUser } from "../../helpers/fixtures.mjs";
import { uniqueEmail } from "../../helpers/net.mjs";

const path = "/users/me";

test("TC_PROF_07 the profile API rejects a 501-character bio", async () => {
  const { accessToken } = await createTestUser("prof07");
  const response = await api().patch(path).set(authHeader(accessToken)).send({ bio: "B".repeat(501) });
  expect(response.status).toBe(400);
  expect(response.body.error.bio[0]).toBe("Bio must not exceed 500 characters!");
});

test("TC_PROF_10 the profile API rejects requests without a token", async () => {
  for (const request of [api().get(path), api().patch(path).send({ name: "Alex Turner" })]) {
    const response = await request;
    expect(response.status).toBe(401);
    expect(response.body.message).toBe("Token not found!");
  }
});

test("TC_PROF_11 the profile API persists an exact 500-character bio", async () => {
  const { accessToken } = await createTestUser("prof11");
  const headers = authHeader(accessToken);
  const bio = "B".repeat(500);
  expect((await api().patch(path).set(headers).send({ bio })).status).toBe(200);

  const response = await api().get(path).set(headers);
  expect(response.body.bio).toBe(bio);
});

test("TC_PROF_12 the profile API returns the matching invalid field error", async () => {
  const { accessToken } = await createTestUser("prof12");
  const fixtures = [
    ["name", "   ", "Name is required!"],
    ["name", "A".repeat(101), "Name must not exceed 100 characters!"],
    ["jobTitle", "T".repeat(101), "Job title must not exceed 100 characters!"],
    ["avatarUrl", "not-a-url", "Must be a valid URL!"],
  ];
  for (const [field, value, message] of fixtures) {
    const response = await api().patch(path).set(authHeader(accessToken)).send({ [field]: value });
    expect(response.status).toBe(400);
    expect(response.body.error[field]).toContain(message);
  }
});

test("TC_PROF_13 PATCH cannot change the account email", async () => {
  const { email, accessToken } = await createTestUser("prof13");
  const response = await api().patch(path).set(authHeader(accessToken))
    .send({ email: uniqueEmail("prof13-other") });
  expect(response.body.user.email).toBe(email);
});

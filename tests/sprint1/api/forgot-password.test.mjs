import { expect, test } from "@jest/globals";
import { api } from "../../helpers/api.mjs";
import { uniqueEmail, uniqueIp } from "../../helpers/net.mjs";

const path = "/auth/forgotPassword";

test("TC_FP_02 recovery is generic for unregistered email", async () => {
  const response = await api().post(path).send({ email: uniqueEmail("fp02") });
  expect(response.status).toBe(200);
  expect(response.body).toEqual({
    message: "Password reset link has been sent, please check your email!",
  });
});

test("TC_FP_10 omitted recovery email returns the current API error", async () => {
  const response = await api().post(path).send({});
  expect(response.status).toBe(500);
  expect(response.body).toEqual({ message: "Internal server error!" });
});

test("TC_FP_12 the eleventh recovery request is the first rate-limited request", async () => {
  const client = api(uniqueIp());
  const email = uniqueEmail("fp12");
  const responses = [];
  for (let attempt = 0; attempt < 11; attempt++) {
    responses.push(await client.post(path).send({ email }));
  }
  expect(responses.findIndex(({ status }) => status === 429) + 1).toBe(11);
  expect(responses[10].body).toEqual({
    success: false,
    code: "RATE_LIMIT_EXCEEDED",
    message: "Too many attempts, please try again in 15 minutes.",
  });
});

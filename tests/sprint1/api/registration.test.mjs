import { expect, test } from "@jest/globals";
import { api, registerUser } from "../../helpers/api.mjs";
import { uniqueEmail, uniqueIp } from "../../helpers/net.mjs";

test("TC_REG_06 registration rejects an existing email in either case", async () => {
  const email = uniqueEmail("reg06");
  const credentials = { name: "Huynh Dinh", password: "P@ssword123" };
  const created = await registerUser({ ...credentials, email });
  expect(created.status).toBe(201);

  for (const duplicate of [email, email.toUpperCase()]) {
    const response = await registerUser({ ...credentials, email: duplicate });
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      code: "ACCOUNT_EXISTS",
      message: "Account already exists!",
    });
  }
});

test("TC_REG_13 registration accepts the inclusive name and password boundaries", async () => {
  for (const name of ["A", "A".repeat(100)]) {
    const response = await registerUser({
      name,
      email: uniqueEmail("reg13"),
      password: "Pass123!",
    });
    expect(response.status).toBe(201);
  }
});

test("TC_REG_14 registration reports the first error for each invalid field", async () => {
  const fixtures = [
    ["name", "   ", "Full name is required"],
    ["name", "A".repeat(101), "Name must not exceed 100 characters"],
    ["email", "   ", "Email is required"],
    ["email", "plainaddress", "Please enter a valid email address"],
    ["password", "", "Password is required"],
    ["password", "Pass12!", "Password must be at least 8 characters"],
  ];
  for (const [field, value, message] of fixtures) {
    const response = await api().post("/auth/register").send({
      name: "Alex Dev",
      email: uniqueEmail("reg14"),
      password: "P@ssword123",
      [field]: value,
    });
    expect(response.status).toBe(400);
    expect(response.body.error[field][0]).toBe(message);
  }
});

test("TC_REG_15 the eleventh registration attempt is rate-limited", async () => {
  const client = api(uniqueIp());
  for (let attempt = 1; attempt <= 10; attempt++) {
    await client.post("/auth/register").send({});
  }
  const response = await client.post("/auth/register").send({});
  expect(response.status).toBe(429);
  expect(response.body.message).toBe("Too many attempts, please try again in 15 minutes.");
});

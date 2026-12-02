import { expect, test } from "@jest/globals";
import { resetPasswordValid } from "../../../server/src/validators/auth.validation.js";

test("TC_RP_15 the reset validator accepts a 129-character password", () => {
  const newPassword = "A1@" + "a".repeat(126);
  expect(resetPasswordValid.safeParse({ newPassword }).success).toBe(true);
});

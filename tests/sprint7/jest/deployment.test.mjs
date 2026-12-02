import { expect, test } from "@jest/globals";
import { geminiConfiguration } from "../../../server/src/services/geminiRouting.service.js";
import { ServiceError } from "../../../server/src/utils/serviceError.js";

test("TC_DVT_24 reports the required missing Unit Test Gemini key", () => {
  const names = ["NODE_ENV", "GEMINI_REQUIRE_DEDICATED_KEYS", "GEMINI_UNIT_TEST_API_KEY", "GEMINI_API_KEY"];
  const original = names.map((name) => process.env[name]);
  try {
    process.env.NODE_ENV = "test";
    process.env.GEMINI_REQUIRE_DEDICATED_KEYS = "true";
    delete process.env.GEMINI_UNIT_TEST_API_KEY;
    process.env.GEMINI_API_KEY = "dvt-dummy";
    let thrown;
    try {
      geminiConfiguration("unit-test", { required: true });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ServiceError);
    expect(thrown).toMatchObject({
      statusCode: 503,
      code: "AI_KEY_NOT_CONFIGURED",
      message: "GEMINI_UNIT_TEST_API_KEY is not configured for unit-test",
    });
  } finally {
    names.forEach((name, index) => {
      if (original[index] === undefined) delete process.env[name];
      else process.env[name] = original[index];
    });
  }
});

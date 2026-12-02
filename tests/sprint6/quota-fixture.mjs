import fs from "node:fs";
import { jest } from "@jest/globals";

const quotaFile = /[\\/]\.covai-data[\\/]gemini-token-quotas\.test\.json$/;
const quotaDirectory = /[\\/]server[\\/]\.covai-data$/;
const isQuotaFile = (path) => quotaFile.test(String(path));

export async function withQuotaTracker(keys, run) {
  const env = {
    GEMINI_DEFAULT_TOKEN_QUOTA: "1000000",
    GEMINI_API_KEY: undefined,
    GEMINI_KEY_UNIT_TEST: undefined,
    GEMINI_KEY_INTEGRATION_TEST: undefined,
    GEMINI_KEY_E2E_TEST: undefined,
    GEMINI_KEY_CHATBOX: undefined,
    AI_QUOTA_TIMEZONE: "Asia/Ho_Chi_Minh",
    ...keys,
  };
  const previousEnv = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  function setEnv(values) {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }

  // Redirect only tracker persistence. The real tracker still reads and writes its state.
  const { existsSync, readFileSync, writeFileSync } = fs;
  let storage;
  const spies = [
    jest.spyOn(fs, "existsSync").mockImplementation((path) => {
      if (isQuotaFile(path)) return storage !== undefined;
      return quotaDirectory.test(String(path)) || existsSync(path);
    }),
    jest.spyOn(fs, "readFileSync").mockImplementation((path, ...args) =>
      isQuotaFile(path) ? storage : readFileSync(path, ...args)),
    jest.spyOn(fs, "writeFileSync").mockImplementation((path, data, ...args) => {
      if (isQuotaFile(path)) storage = data;
      else writeFileSync(path, data, ...args);
    }),
  ];
  try {
    setEnv(env);
    await jest.isolateModulesAsync(async () => {
      const tracker = await import("../../server/src/services/geminiTokenTracker.service.js");
      await run(tracker);
    });
  } finally {
    for (const spy of spies) spy.mockRestore();
    setEnv(previousEnv);
  }
}

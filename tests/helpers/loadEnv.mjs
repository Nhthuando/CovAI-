import { existsSync, readFileSync } from "node:fs";
import { env, loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const envPath = fileURLToPath(new URL("../.env", import.meta.url));
if (existsSync(envPath)) {
  loadEnvFile(envPath);
  // Jest gives each test file its own copy of process.env.
  if (env !== process.env) {
    for (const [key, value] of Object.entries(env)) process.env[key] ??= value;
  }
}

process.env.CLIENT_URL ??= "http://localhost:5173";
process.env.API_URL ??= "http://localhost:5000/api";
const serverEnvPath = fileURLToPath(
  new URL("../../server/.env", import.meta.url),
);
if (existsSync(serverEnvPath)) {
  for (const [key, value] of Object.entries(
    parseEnv(readFileSync(serverEnvPath, "utf8")),
  )) {
    process.env[key] ??= value;
  }
}
process.env.LIVE_URL ??= "https://covai.tech";
process.env.taikhoan_covaitech ??= "huynhtandinh.dev@gmail.com";
process.env.matkhau_covaitech ??= "P@ssword123";

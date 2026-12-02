import supertest from "supertest";
import "./loadEnv.mjs";
import { uniqueIp } from "./net.mjs";

export function api(ip) {
  const { origin, pathname } = new URL(process.env.API_URL);
  const prefix = pathname.replace(/\/+$/, "");
  const client = supertest(origin);
  const methods = ["get", "post", "put", "patch", "delete", "head", "options"];
  return Object.fromEntries(methods.map((method) => [
    method,
    (path) => client[method](`${prefix}${path}`).set("X-Forwarded-For", ip ?? uniqueIp()),
  ]));
}

export function setCookie(response, name) {
  return response.headers["set-cookie"]?.find((cookie) => cookie.startsWith(`${name}=`));
}

async function authRequest(path, credentials) {
  const ip = uniqueIp();
  const response = await api(ip).post(path).send(credentials);
  return {
    status: response.status,
    body: response.body,
    accessToken: response.body.accessToken,
    refreshCookie: setCookie(response, "refreshToken")?.split(";", 1)[0],
    ip,
  };
}

export function registerUser({ name, email, password }) {
  return authRequest("/auth/register", { name, email, password });
}

export function loginUser({ email, password }) {
  return authRequest("/auth/login", { email, password });
}

export function authHeader(token) {
  return { Authorization: `Bearer ${token}` };
}

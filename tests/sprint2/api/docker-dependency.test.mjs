import { jest, test, expect } from "@jest/globals";
import { withProject } from "../project-fixtures.mjs";

const files = {
  "package.json": JSON.stringify({ name: "dependency-fixture", version: "1.0.0" }),
  "index.js": "module.exports = 1;",
};

test("TC_DOC_02 requires a string packageName", () => withProject("doc02", files, async ({ client, snapshot }) => {
  for (const body of [{}, { packageName: 17 }]) {
    const result = await client.post(`/coverage/${snapshot.id}/install-dependency`).send(body);
    expect(result.status).toBe(400);
    expect(result.body.message).toBe("packageName is required.");
  }
}));

test("TC_DOC_03 rejects invalid npm package names verbatim", () => withProject("doc03", files, async ({ client, snapshot }) => {
  for (const packageName of [" ", "-demo", "demo package", "demo@1.0.0", "a".repeat(215)]) {
    const result = await client.post(`/coverage/${snapshot.id}/install-dependency`).send({ packageName });
    expect(result.status).toBe(400);
    expect(result.body.message).toBe(`Invalid or unsafe package name: '${packageName}'`);
  }
}));

test("TC_DOC_04 installs a missing development dependency", () => withProject("doc04", files, async ({ client, snapshot }) => {
  const result = await client.post(`/coverage/${snapshot.id}/install-dependency`).send({
    packageName: "is-number", isDev: true, rerunTests: false,
  });
  expect(result.status).toBe(200);
  expect(result.body.message).toBe("Installed package 'is-number' successfully.");
}), 240_000);

import test from "node:test";
import assert from "node:assert/strict";
import { QueryClient } from "@tanstack/react-query";
import { loadFrameworks, workspaceData } from "./systemWorkspaceData.js";

test("framework discovery shares in-flight requests and honors warmup and invalidation", async () => {
  const client = new QueryClient();
  const key = ["systemFrameworks", "project", "snapshot"];
  const response = { data: { recommendedFramework: "cypress" } };
  let calls = 0;
  const load = () => loadFrameworks(client, "project", "snapshot", async (...args) => {
    assert.deepEqual(args, key.slice(1));
    calls += 1;
    return response;
  });
  client.setQueryData(key, response);
  assert.deepEqual(await load(), response);
  assert.equal(calls, 0);
  await client.invalidateQueries({ queryKey: key });
  assert.deepEqual(await Promise.all([load(), load()]), [response, response]);
  assert.equal(calls, 1);
  client.clear();
});

test("a pending snapshot can retry discovery after a 409", async () => {
  const client = new QueryClient();
  const error = Object.assign(new Error("Not ready"), { response: { status: 409 } });
  await assert.rejects(loadFrameworks(client, "p", "s", async () => { throw error; }), error);
  const result = await loadFrameworks(client, "p", "s", async () => ({ data: {} }));
  assert.deepEqual(result, { data: {} });
  client.clear();
});

test("workspace restores all five resources and clears missing results", () => {
  const summary = { hasRun: true };
  const catalog = { files: [] };
  const draft = { aiTestId: "draft" };
  const plans = [{ filePath: "example.spec.js" }];
  const setup = { ready: true };
  assert.deepEqual(workspaceData({
    summaryResponse: { data: summary }, catalogResponse: catalog,
    draftResponse: draft, plansResponse: plans, setupResponse: setup,
  }), { summary, catalog, draft, plans, setup });
  assert.deepEqual(workspaceData({ plansResponse: {} }), {
    summary: null, catalog: null, draft: null, plans: [], setup: null,
  });
});

import test from "node:test";
import assert from "node:assert/strict";

if (typeof globalThis.localStorage === "undefined") {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
}
if (typeof globalThis.window === "undefined") {
  globalThis.window = {
    dispatchEvent: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { origin: "http://localhost:5173", hostname: "localhost" },
  };
}

const {
  cancelSecurityScanJobApi,
  exportSecurityScanReportApi,
  getSecurityScanHistoryApi,
  getSecurityScanReportApi,
  getSecurityScanRulesApi,
  triggerSecurityScanApi,
} = await import("./securityScan.service.js");

function makeJsonResponse(payload, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => payload,
  };
}

test("securityScan.service API helpers send expected URLs, methods, queries, and parse responses", async () => {
  globalThis.localStorage.setItem("token", "test-access-token");
  const calls = [];
  const mockFetch = async (url, init = {}) => {
    calls.push({ url, init });
    if (url.includes("/export")) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="report-p1.csv"',
        }),
        text: async () => "severity,type\r\nHIGH,XSS_RISK",
      };
    }
    if (url.includes("/history")) {
      return makeJsonResponse({ success: true, data: [{ id: "job-1", status: "SUCCESS" }] });
    }
    if (url.includes("/rules")) {
      return makeJsonResponse({ success: true, data: [{ id: "SEC-001" }] });
    }
    if (url.includes("/cancel")) {
      return makeJsonResponse({ success: true, data: { id: "job-1", status: "CANCELED" } });
    }
    if (init.method === "POST") {
      return makeJsonResponse({ success: true, data: { job: { id: "job-2" }, reused: false } }, { status: 202 });
    }
    return makeJsonResponse({ success: true, data: { projectId: "p1", findings: [] } });
  };

  const report = await getSecurityScanReportApi("p1", "snap 1", mockFetch);
  assert.equal(report.projectId, "p1");
  assert.match(calls[0].url, /\/projects\/p1\/security-scan\?snapshotId=snap\+1$/);
  assert.equal(calls[0].init.headers.Authorization, "Bearer test-access-token");

  const triggered = await triggerSecurityScanApi("p1", { snapshotId: "s1", includeAi: false }, mockFetch);
  assert.equal(triggered.job.id, "job-2");
  assert.equal(calls[1].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[1].init.body), { snapshotId: "s1", includeAi: false });

  const history = await getSecurityScanHistoryApi("p1", { limit: 5 }, mockFetch);
  assert.equal(history[0].id, "job-1");
  assert.match(calls[2].url, /\/security-scan\/history\?limit=5$/);

  const rules = await getSecurityScanRulesApi("p1", mockFetch);
  assert.equal(rules[0].id, "SEC-001");

  const exported = await exportSecurityScanReportApi("p1", { format: "csv" }, mockFetch);
  assert.equal(exported.filename, "report-p1.csv");
  assert.match(exported.content, /XSS_RISK/);

  const canceled = await cancelSecurityScanJobApi("p1", "job-1", mockFetch);
  assert.equal(canceled.status, "CANCELED");

  await assert.rejects(
    () =>
      getSecurityScanReportApi("p1", null, async () =>
        makeJsonResponse({ message: "Forbidden" }, { ok: false, status: 403 }),
      ),
    (err) => err.message === "Forbidden" && err.status === 403,
  );
});

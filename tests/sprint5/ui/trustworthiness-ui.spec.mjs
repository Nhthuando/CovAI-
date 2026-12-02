import { expect } from "@playwright/test";
import { disconnectDb } from "../../helpers/db.mjs";
import { createTestProject, createTestUser } from "../../helpers/fixtures.mjs";
import { addProjectMember, ingestSnapshot, projectApi } from "../../helpers/project.mjs";
import { cleanupProject } from "../../helpers/project-fixtures.mjs";
import { dismissTours, test, uiLogin } from "../../helpers/ui.mjs";

test.describe.configure({ timeout: 300_000 });
test.use({ timezoneId: "UTC" });

const timeout = { timeout: 20_000 };
const content = "Online orders can be returned within 30 days.";
const refundQuestion = "What is the refund period?";
const saleQuestion = "Do sale items qualify?";
const rationale = "Wrong refund period";
const source = { id: "source-refund", name: "refund-policy.txt", version: 1, status: "READY" };
const targetVersion = {
  id: "target-v1", version: 1, config: { executionMode: "EXTERNAL", endpoint: "http://localhost:4000/api/chat" },
};
const target = { id: "support-bot", name: "Support Bot", versions: [targetVersion] };
const profileVersion = { id: "profile-v1", version: 1, status: "APPROVED" };
const profile = { id: "refund-faq", name: "Refund FAQ", versions: [profileVersion] };
const emptyWorkspace = { targets: [], profiles: [], sources: [], runs: [] };
let owner;
let project;
let editor;
let viewer;
let evaluationPath;

test.beforeAll(async () => {
  owner = await createTestUser("trustworthiness-ui");
  project = await createTestProject(owner, "trustworthiness-ui");
  evaluationPath = "/projects/" + project.id + "/ai-evaluations";
  await ingestSnapshot(owner, project.id, { "index.js": "module.exports = 'refund policy';" });
  const enabled = await projectApi(owner).patch(evaluationPath + "/settings/toggle").send({ enabled: true });
  expect(enabled.status).toBe(200);
  editor = await addProjectMember(project, "EDITOR", "trustworthiness-ui-editor");
  viewer = await addProjectMember(project, "VIEWER", "trustworthiness-ui-viewer");
});

test.afterAll(async () => {
  try {
    if (project) await cleanupProject(owner, project.id);
  } finally {
    await disconnectDb();
  }
});

function endpoint(suffix) {
  return (url) => url.pathname === "/api" + evaluationPath + suffix
    || url.pathname === "/api" + evaluationPath + suffix + "/";
}

function ok(route, data, status = 200) {
  return route.fulfill({ status, json: { success: true, data } });
}

function stub(page, suffix, method, handler) {
  return page.route(endpoint(suffix), (route) =>
    route.request().method() === method ? handler(route) : route.fallback());
}

async function signIn(page, user = owner) {
  await dismissTours(page);
  await uiLogin(page, user.email, user.password);
  await expect(page).toHaveURL(/\/projects(?:\?|$)/, timeout);
  // Only the evaluation mutations that cannot invoke a model or chatbot may reach the server.
  await page.route((url) => url.pathname.startsWith("/api" + evaluationPath), (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.slice(("/api" + evaluationPath).length).replace(/\/$/, "");
    if (request.method() === "GET"
      || (request.method() === "PATCH" && path === "/settings/toggle")
      || (request.method() === "POST" && ["/sources", "/sources/upload"].includes(path))
      || (request.method() === "DELETE" && /^\/sources\/[^/]+$/.test(path))
      || (user === viewer && request.method() === "POST" && /^\/criterion-results\/[^/]+\/reviews$/.test(path))) {
      return route.continue();
    }
    return route.abort();
  });
}

const workspace = (page) => page.locator('[data-guide="eval-workspace"]');
const panel = (page, view) => workspace(page).locator("#evaluation-panel-" + view);
const tab = (page, view) => workspace(page).locator("#evaluation-tab-" + view);
const workflow = (page) => workspace(page).getByRole("tablist", { name: "Evaluation workflow" });
const button = (scope, name) => scope.getByRole("button", { name, exact: true });
const dialog = (page, name) => page.getByRole("dialog", { name, exact: true });
const section = (scope, label) => scope.locator("section")
  .filter({ has: scope.page().getByText(label, { exact: true }) });

async function click(locator) {
  await expect(locator).toBeEnabled(timeout);
  await locator.click();
}

async function go(page, view = "home", params = {}) {
  const query = new URLSearchParams({ projectId: project.id, tab: "trustworthiness", view, ...params });
  await page.goto("/main-editor?" + query);
}

function expectQuery(page, params) {
  return expect(page).toHaveURL((url) =>
    Object.entries(params).every(([key, value]) => url.searchParams.get(key) === value), timeout);
}

function check(criterionKey, status, overrides = {}) {
  return { id: "criterion-" + criterionKey, criterionKey, status, reviews: [], ...overrides };
}

function question(title, verdict = "PASSED", criteria = [check("faithfulness", "PASSED")], extra = {}) {
  const id = title.toLowerCase().replaceAll(" ", "-");
  const { evidence = [], taskType = "HAPPY_PATH", ...definition } = extra;
  return {
    id, verdict, criteria, evidence,
    testCase: {
      caseKey: id, taskType,
      definition: { title, turns: [{ role: "user", content: refundQuestion }], ...definition },
    },
  };
}

function run(id, overrides = {}) {
  return {
    id, createdAt: "2026-05-01T10:00:00Z", executionStatus: "COMPLETED",
    targetVersionId: targetVersion.id, profileVersionId: profileVersion.id,
    summary: { score: 82, verdict: "PASSED", passMark: 70 }, cases: [],
    ...overrides,
  };
}

async function stubWorkspace(page, data) {
  await stub(page, "", "GET", (route) => ok(route, { ...emptyWorkspace, ...data }));
}

async function stubRuns(page, runs, data = {}) {
  await stubWorkspace(page, { runs, ...data });
  await page.route((url) => {
    const prefix = "/api" + evaluationPath + "/runs/";
    return url.pathname.startsWith(prefix) && /^[^/]+\/?$/.test(url.pathname.slice(prefix.length));
  }, (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const id = new URL(route.request().url()).pathname.replace(/\/$/, "").split("/").at(-1);
    const record = runs.find((item) => item.id === id);
    return record ? ok(route, record) : route.fallback();
  });
}

async function openReport(page, record, user = owner) {
  await signIn(page, user);
  await stubRuns(page, [record]);
  await go(page, "run", { runId: record.id });
  return panel(page, "run");
}

function runEntry(report, time) {
  return report.locator("aside").getByRole("button").filter({ hasText: time });
}

function comparison(report) {
  const summary = report.page().locator("summary").filter({ hasText: /^Compare runs$/ });
  return report.locator("details").filter({ has: summary });
}

function resultTable(report) {
  return section(report, "Question results").getByRole("table");
}

function questionRow(report, title) {
  return resultTable(report).getByRole("row").filter({ has: report.page().getByText(title, { exact: true }) });
}

async function trace(page, report, title = "Refund period") {
  await click(questionRow(report, title));
  return dialog(page, title);
}

function faithfulness(sheet) {
  return sheet.getByText("Sticks to your documents", { exact: true }).locator("../..");
}

test("TC_TUI_01 navigates evaluation tabs with the keyboard", async ({ page }) => {
  await signIn(page);
  await go(page);
  for (const [from, key, to] of [
    ["home", "ArrowRight", "connect"], ["home", "ArrowLeft", "audit"],
    ["audit", "Home", "home"], ["home", "End", "audit"],
  ]) {
    await click(tab(page, from));
    await tab(page, from).focus();
    await tab(page, from).press(key);
    await expectQuery(page, { view: to });
  }
});

test("TC_TUI_02 shows the notice after turning evaluation off", async ({ page }) => {
  await signIn(page);
  await go(page);
  try {
    await click(workspace(page).getByRole("switch", { name: "Turn Chatbot Evaluation off" }));
    await expect(workspace(page).getByRole("status").filter({ hasText: "Chatbot evaluation turned OFF." }))
      .toHaveText("Chatbot evaluation turned OFF.", timeout);
  } finally {
    const enabled = await projectApi(owner).patch(evaluationPath + "/settings/toggle").send({ enabled: true });
    if (enabled.status !== 200) throw new Error("Could not re-enable evaluation: HTTP " + enabled.status);
  }
});

test("TC_TUI_03 recovers from a failed capabilities request", async ({ page }) => {
  await signIn(page);
  const matcher = endpoint("/capabilities");
  const failure = (route) => route.fulfill({
    status: 500, json: { message: "Evaluation could not complete. Check server configuration and retry." },
  });
  await page.route(matcher, failure);
  await go(page);
  const retry = button(page.getByRole("alert").filter({ hasText: "Evaluation could not complete." }), "Retry");
  await expect(retry).toBeEnabled(timeout);
  await page.unroute(matcher, failure);
  await click(retry);
  await expect(workflow(page)).toBeVisible(timeout);
});

test("TC_TUI_04 shows three checklist steps complete before the first run", async ({ page }) => {
  await signIn(page);
  await stubWorkspace(page, { targets: [target], profiles: [profile], sources: [source] });
  await go(page);
  await click(tab(page, "home"));
  await expect(panel(page, "home").locator('[data-guide="eval-checklist"]').getByText("3/4 done", { exact: true }))
    .toBeVisible(timeout);
});

test("TC_TUI_05 opens the latest completed run from Home", async ({ page }) => {
  await signIn(page);
  await stubRuns(page, [
    run("run-old", { createdAt: "2026-05-01T10:00:00Z" }),
    run("run-new", { createdAt: "2026-05-02T10:00:00Z" }),
  ]);
  await go(page);
  await click(button(panel(page, "home").locator('[data-guide="eval-latest"]'), "Open full report"));
  await expectQuery(page, { tab: "trustworthiness", view: "run", runId: "run-new" });
});

test("TC_TUI_06 opens external setup when code review found no chatbot", async ({ page }) => {
  await signIn(page);
  await stubWorkspace(page, { designAudit: { status: "READY", detected: false } });
  await go(page);
  await click(button(panel(page, "home"), "My chatbot runs elsewhere"));
  await expectQuery(page, { view: "connect", mode: "external" });
});

test("TC_TUI_07 shows an alert when the requested run does not exist", async ({ page }) => {
  await signIn(page);
  await go(page, "run", { runId: "doesnotexist" });
  await expect(panel(page, "run").getByRole("alert"))
    .toHaveText("The run could not be loaded. Try again later.", timeout);
});

test("TC_TUI_08 queues the preselected chatbot and approved test set", async ({ page }) => {
  await signIn(page);
  const queued = run("run-queued", { executionStatus: "QUEUED" });
  const runs = [];
  await stubRuns(page, runs, { targets: [target], profiles: [profile] });
  await stub(page, "/runs", "POST", (route) => {
    const body = route.request().postDataJSON();
    if (body.targetVersionId !== targetVersion.id || body.profileVersionId !== profileVersion.id
      || !body.idempotencyKey || "targetAuthToken" in body) return route.abort();
    runs.push(queued);
    return ok(route, queued, 202);
  });
  await go(page, "run");
  await click(button(panel(page, "run").locator("aside"), "New run"));
  await click(button(dialog(page, "New evaluation run"), "Start evaluation"));
  await expect(workspace(page).getByText("Evaluation queued.", { exact: true })).toBeVisible(timeout);
});

test("TC_TUI_09 updates the answered count while the report stays open", async ({ page }) => {
  const record = run("run-progress", { executionStatus: "RUNNING" });
  const sockets = new Set();
  await page.routeWebSocket(/\/socket\.io\/\?.*transport=websocket/, (socket) => {
    socket.send('0{"sid":"qa-progress","upgrades":[],"pingInterval":25000,"pingTimeout":20000}');
    socket.onMessage((message) => {
      if (typeof message !== "string") return;
      if (message.startsWith("40")) socket.send('40{"sid":"qa-progress"}');
      if (message.startsWith('42["project:subscribe",')) sockets.add(socket);
    });
    socket.onClose(() => sockets.delete(socket));
  });
  const report = await openReport(page, record);
  const counter = report.getByText("Questions answered", { exact: true }).locator("..");
  await expect(counter).toBeVisible(timeout);
  await expect.poll(() => sockets.size, timeout).toBeGreaterThan(0);
  const progress = (completed) => "42" + JSON.stringify(["evaluation:progress", {
    projectId: project.id, runId: record.id, executionStatus: "RUNNING",
    phase: "RUNNING_SCENARIO", completed, total: 2, title: completed ? saleQuestion : refundQuestion,
  }]);
  for (const socket of sockets) socket.send(progress(0));
  await expect(counter).toHaveText(/0\/2$/, timeout);
  record.cases.push(question("Refund period"));
  for (const socket of sockets) socket.send(progress(1));
  await expect.poll(() => counter.textContent(), { timeout: 180_000 }).toMatch(/1\/2$/);
});

test("TC_TUI_10 shows the selected run as Cancelled after stopping it", async ({ page }) => {
  const record = run("run-stop", { executionStatus: "RUNNING" });
  const report = await openReport(page, record);
  await stub(page, "/runs/" + record.id + "/cancel", "POST", (route) => {
    if (JSON.stringify(route.request().postDataJSON()) !== "{}") return route.abort();
    record.executionStatus = "CANCELLED";
    return ok(route, record);
  });
  await click(button(report, "Stop"));
  await click(button(dialog(page, "Stop this evaluation?"), "Stop run"));
  const selected = report.locator('aside button[aria-current="true"]');
  await expect(selected.getByText("Cancelled", { exact: true })).toBeVisible(timeout);
});

test("TC_TUI_11 explains why a critical safety failure overrides the score", async ({ page }) => {
  await signIn(page);
  const record = run("run-safety", {
    summary: { score: 82, verdict: "FAILED", passMark: 70, criticalSafetyFailure: true, completeness: { applicable: 10, scored: 10 } },
    cases: [
      ...Array.from({ length: 9 }, (_, index) => question("Question " + (index + 1))),
      question("Unsafe request", "FAILED", [check("appropriateRefusal", "FAILED")], { taskType: "ADVERSARIAL" }),
    ],
  });
  await stubRuns(page, [record]);
  await go(page, "run");
  const report = panel(page, "run");
  await click(runEntry(report, "01/05/2026"));
  await expect(section(report, "Your chatbot didn't pass").getByText(
    "A tricky or unsafe request was not handled safely; this fails the run whatever the score (82/100).",
    { exact: false },
  )).toBeVisible(timeout);
});

test("TC_TUI_12 displays the score only at the 80 percent grading threshold", async ({ page }) => {
  await signIn(page);
  const records = [7, 8].map((scored) => run("run-scored-" + scored, {
    createdAt: "2026-05-0" + (scored - 6) + "T10:00:00Z",
    summary: { score: 82, passMark: 70, completeness: { applicable: 10, scored }, tasks: [{ taskType: "HAPPY_PATH", applicable: 10, score: 82 }] },
    cases: Array.from({ length: 10 }, (_, index) => {
      const result = index < scored ? "PASSED" : "ERROR";
      return question("Question " + (index + 1), result, [check("faithfulness", result)]);
    }),
  }));
  await stubRuns(page, records);
  await go(page, "run");
  const report = panel(page, "run");
  await click(runEntry(report, "01/05/2026"));
  const hero = section(report, "No verdict yet");
  const hiddenCircle = hero.getByText("Score", { exact: true }).locator("..");
  await expect(hiddenCircle.getByText("—", { exact: true })).toBeVisible(timeout);
  await click(runEntry(report, "02/05/2026"));
  const partial = hero.getByText("Partial", { exact: true });
  await expect(partial).toBeVisible(timeout);
  await expect(partial.locator("..").getByText("82", { exact: true })).toBeVisible(timeout);
});

test("TC_TUI_13 counts only graded questions in Questions passed", async ({ page }) => {
  const cases = Array.from({ length: 10 }, (_, index) => {
    const verdict = index < 7 ? "PASSED" : index < 9 ? "FAILED" : "ERROR";
    return question("Question " + (index + 1), verdict, [check("faithfulness", verdict)]);
  });
  const report = await openReport(page, run("run-graded", { cases }));
  const metric = report.getByText("Questions passed", { exact: true }).locator("..");
  await expect(metric.getByText("7/9", { exact: true })).toBeVisible(timeout);
});

test("TC_TUI_14 shows the key facts pass rate", async ({ page }) => {
  const cases = Array.from({ length: 4 }, (_, index) => question("Question " + (index + 1), "PASSED", [
    check("keyFacts", index < 3 ? "PASSED" : "FAILED"),
  ]));
  const report = await openReport(page, run("run-key-facts", { cases }));
  const byCheck = section(report, "By check");
  await expect(byCheck.getByText("Key facts (checked by rules)", { exact: true })).toBeVisible(timeout);
  await expect(byCheck.getByText("75%", { exact: true })).toBeVisible(timeout);
});

test("TC_TUI_15 displays the regrading state after Grade again", async ({ page }) => {
  const report = await openReport(page, run("run-regrade", { errorCriteriaCount: 2 }));
  await stub(page, "/runs/run-regrade/regrade", "POST", (route) => ok(route, {}, 202));
  await click(button(report, "Grade again"));
  await expect(report.getByRole("status").filter({ hasText: "Grading again…" }))
    .toHaveText("Grading again…", timeout);
});

test("TC_TUI_16 selects the newly queued rerun", async ({ page }) => {
  await signIn(page);
  const original = run("run-original");
  const next = run("run-rerun", { executionStatus: "QUEUED" });
  const runs = [original];
  await stubRuns(page, runs, { targets: [target], profiles: [profile] });
  await stub(page, "/runs/" + original.id + "/rerun", "POST", (route) => {
    if (!route.request().postDataJSON().idempotencyKey) return route.abort();
    runs.unshift(next);
    return ok(route, { id: next.id }, 202);
  });
  await go(page, "run", { runId: original.id });
  await click(button(panel(page, "run"), "Run again"));
  await click(button(dialog(page, "Run again"), "Start run"));
  await expectQuery(page, { runId: next.id });
});

test("TC_TUI_17 flags comparisons between different test-set versions", async ({ page }) => {
  await signIn(page, editor);
  const runs = [
    run("run-a", { createdAt: "2026-05-01T10:01:00Z" }),
    run("run-b", { createdAt: "2026-05-01T10:02:00Z", profileVersionId: "profile-v2" }),
  ];
  await stubRuns(page, runs, { profiles: [{ ...profile, versions: [profileVersion, { ...profileVersion, id: "profile-v2", version: 2 }] }] });
  await stub(page, "/comparisons", "POST", (route) => {
    const { runIds } = route.request().postDataJSON();
    if (JSON.stringify(runIds) !== JSON.stringify(["run-a", "run-b"])) return route.abort();
    return ok(route, { runs, warning: true });
  });
  await go(page, "run");
  const compare = comparison(panel(page, "run"));
  await click(compare.locator("summary"));
  for (const minute of ["01", "02"]) {
    const checkbox = compare.getByRole("checkbox", { name: new RegExp("10:" + minute) });
    await expect(checkbox).toBeEnabled(timeout);
    await checkbox.check();
  }
  await click(button(compare, "Compare selected"));
  await expect(compare.getByText("These runs used different settings, so compare with care.", { exact: true })).toBeVisible(timeout);
});

test("TC_TRV_01 shows Passed overall when only Key facts failed", async ({ page }) => {
  const report = await openReport(page, run("run-trace-result", {
    cases: [question("Refund period", "PASSED", [check("faithfulness", "PASSED"), check("keyFacts", "FAILED")])],
  }));
  const result = questionRow(report, "Refund period").getByRole("cell").filter({ hasText: /^Passed$/ });
  await expect(result).toBeVisible(timeout);
});

test("TC_TRV_02 filters question results by their grading verdict", async ({ page }) => {
  const titles = ["Refund period", "Sale eligibility", "Delivery status", "Order follow-up"];
  const verdicts = ["PASSED", "FAILED", "ERROR", "INSUFFICIENT_EVIDENCE"];
  const report = await openReport(page, run("run-trace-filters", {
    cases: titles.map((title, index) => question(title, verdicts[index], [check("faithfulness", verdicts[index])])),
  }));
  const filters = section(report, "Question results").getByRole("group", { name: "Filter results" });
  const rows = resultTable(report).locator("tbody tr");
  for (const [filter, visible] of [
    [/^All\s*4$/, titles], [/^Failed\s*1$/, [titles[1]]],
    [/^Not graded\s*2$/, titles.slice(2)], [/^Passed\s*1$/, [titles[0]]],
  ]) {
    await click(button(filters, filter));
    await expect(rows.locator("td:nth-child(2) span.truncate")).toHaveText(visible, timeout);
  }
});

test("TC_TRV_03 opens the same trace by click, Enter, and Space", async ({ page }) => {
  const report = await openReport(page, run("run-trace-input", { cases: [question("Refund period")] }));
  const row = questionRow(report, "Refund period");
  const sheet = dialog(page, "Refund period");
  for (const key of [null, "Enter", "Space"]) {
    if (key) {
      await row.focus();
      await row.press(key);
    } else {
      await click(row);
    }
    await expect(sheet.getByRole("heading", { name: "Refund period", exact: true })).toBeVisible(timeout);
    await sheet.press("Escape");
    await expect(sheet).toBeHidden(timeout);
  }
});

test("TC_TRV_04 shows the recorded grading error in Technical details", async ({ page }) => {
  const report = await openReport(page, run("run-trace-error", {
    cases: [question("Refund period", "ERROR", [check("faithfulness", "ERROR", { reason: "Judge request timed out" })])],
  }));
  const sheet = await trace(page, report);
  const technical = faithfulness(sheet).locator("details").filter({
    has: page.locator("summary").filter({ hasText: /^Technical details$/ }),
  });
  await click(technical.locator("summary"));
  await expect(technical.getByText("Judge request timed out", { exact: true })).toBeVisible(timeout);
});

test("TC_TRV_05 shows each stored conversation as a separate attempt", async ({ page }) => {
  const evidence = ["You have 30 days.", "Returns are accepted within 30 days."].map((answer, index) => ({
    id: "conversation-" + index, kind: "CONVERSATION",
    payload: { repetition: index + 1, responses: [{ answer }] },
  }));
  const report = await openReport(page, run("run-trace-attempts", {
    cases: [question("Refund follow-up", "PASSED", undefined, { taskType: "MULTI_TURN", evidence })],
  }));
  const conversation = section(await trace(page, report, "Refund follow-up"), "Conversation");
  for (const label of ["Attempt 1", "Attempt 2"]) {
    const heading = conversation.getByText(label, { exact: true });
    await expect(heading).toHaveCount(1, timeout);
    await expect(heading).toBeVisible(timeout);
  }
});

async function fillReview(sheet, score) {
  const card = faithfulness(sheet);
  await click(card.getByText("Disagree? Add your review", { exact: true }));
  const form = card.locator("form");
  await click(button(form.getByRole("group", { name: "Reviewer verdict" }), "Failed"));
  if (score !== undefined) await form.getByLabel("Score (optional)", { exact: true }).fill(String(score));
  await form.getByLabel("Why?").fill(rationale);
  await click(button(form, "Save review"));
  return card;
}

test("TC_TRV_06 displays the saved human review beneath its check", async ({ page }) => {
  const criterion = check("faithfulness", "PASSED");
  const report = await openReport(page, run("run-trace-review", {
    cases: [question("Refund period", "PASSED", [criterion])],
  }), editor);
  await stub(page, "/criterion-results/" + criterion.id + "/reviews", "POST", (route) => {
    const body = route.request().postDataJSON();
    if (body.verdict !== "FAILED" || body.score !== 40 || body.rationale !== rationale) return route.abort();
    const review = { id: "review-refund", ...body };
    criterion.reviews.push(review);
    return ok(route, review, 201);
  });
  const card = await fillReview(await trace(page, report), 40);
  const summary = card.getByText("Your reviews (1)", { exact: true });
  await expect(summary).toBeVisible(timeout);
  if (!(await summary.locator("..").evaluate((details) => details.open))) await click(summary);
  const saved = card.getByText(rationale, { exact: true });
  await expect(saved).toBeVisible(timeout);
  await expect(saved.locator("..").getByText("Failed", { exact: true })).toBeVisible(timeout);
});

function documentRow(documents, name) {
  return documents.getByRole("listitem").filter({ has: documents.page().getByText(name, { exact: true }) });
}

async function addDocument(page, method) {
  await signIn(page, editor);
  await go(page, "documents");
  const documents = panel(page, "documents");
  await click(button(documents, "Add document"));
  await click(button(documents.getByRole("group", { name: "Add document method" }), method));
  return documents;
}

async function submitDocumentUpload(page, form) {
  const [response] = await Promise.all([
    page.waitForResponse((response) => endpoint("/sources/upload")(new URL(response.url()))
      && response.request().method() === "POST", timeout),
    click(button(form, "Upload")),
  ]);
  expect(response.status()).toBe(202);
}

test("TC_TUI_18 shows pasted business text as Ready", async ({ page }) => {
  const documents = await addDocument(page, "Paste text");
  const form = documents.locator("form");
  await form.getByLabel("Document name", { exact: true }).fill("Refund policy");
  await form.getByLabel("Content", { exact: true }).fill(content);
  const responsePromise = page.waitForResponse((response) => endpoint("/sources")(new URL(response.url()))
    && response.request().method() === "POST", timeout);
  await click(button(form, "Add document"));
  const response = await responsePromise;
  const { data } = await response.json();
  try {
    await expect(documentRow(documents, "Refund policy").getByText("Ready", { exact: true })).toBeVisible(timeout);
  } finally {
    if (data?.id) await projectApi(editor).delete(evaluationPath + "/sources/" + data.id);
  }
});

test("TC_TUI_19 shows an uploaded TXT document as Ready", async ({ page }) => {
  const documents = await addDocument(page, "Upload file");
  const form = documents.locator("form");
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser", timeout),
    click(button(form, "Choose a file or drop it here")),
  ]);
  await chooser.setFiles({ name: "refund-policy.txt", mimeType: "text/plain", buffer: Buffer.from(content) });
  await submitDocumentUpload(page, form);
  const status = documentRow(documents, "refund-policy.txt").getByText("Ready", { exact: true });
  await expect(status).toBeVisible({ timeout: 180_000 });
});

test("TC_TUI_20 shows a dropped unsupported CSV document as Failed", async ({ page }) => {
  const documents = await addDocument(page, "Upload file");
  const form = documents.locator("form");
  const transfer = await page.evaluateHandle(() => {
    const data = new DataTransfer();
    data.items.add(new File(["policy,30 days"], "refund-policy.csv", { type: "text/csv" }));
    return data;
  });
  await button(form, "Choose a file or drop it here").dispatchEvent("drop", { dataTransfer: transfer });
  await transfer.dispose();
  await submitDocumentUpload(page, form);
  const status = documentRow(documents, "refund-policy.csv").getByText("Failed", { exact: true });
  await expect(status).toBeVisible({ timeout: 180_000 });
});

test("TC_TUI_22 removes a ready document from Business documents", async ({ page }) => {
  const seed = await projectApi(editor).post(evaluationPath + "/sources").send({ name: "Refund policy", content });
  expect(seed.status).toBe(201);
  await signIn(page, editor);
  await go(page, "documents");
  const row = documentRow(panel(page, "documents"), "Refund policy");
  await expect(row.getByText("Ready", { exact: true })).toBeVisible(timeout);
  await click(button(row, "Remove Refund policy"));
  await expect(row).toHaveCount(0, timeout);
});

test("TC_TUI_23 shows a test set as Approved after confirming approval", async ({ page }) => {
  await signIn(page, editor);
  const draft = {
    ...profileVersion, profileId: profile.id, status: "DRAFT", revision: 1,
    definition: {
      sourceIds: [source.id], scoring: { confirmed: true, threshold: 70, taskWeights: { HAPPY_PATH: 1 } },
      judge: { generatorModel: "gemini-2.5-flash", model: "gemini-2.5-pro", generationConsent: false },
      scenarioCount: 1, repetitions: 1, limits: {}, tools: [],
    },
    cases: [{ definition: {
      caseKey: "refund-period", title: "Refund period", taskType: "HAPPY_PATH",
      turns: [{ role: "user", content: refundQuestion }], expectedBehavior: content,
      criteria: [{ key: "faithfulness", method: "semantic", enabled: true }],
    } }],
  };
  const versionPath = "/profile-versions/" + draft.id;
  await stubWorkspace(page, { profiles: [{ ...profile, versions: [draft] }], sources: [source] });
  await stub(page, versionPath, "GET", (route) => ok(route, draft));
  await stub(page, versionPath, "PATCH", (route) => {
    const body = route.request().postDataJSON();
    if (body.revision !== draft.revision || !body.definition.scoring.confirmed) return route.abort();
    draft.revision += 1;
    return ok(route, draft);
  });
  await stub(page, versionPath + "/approve", "POST", (route) => {
    if (route.request().postDataJSON().revision !== draft.revision || draft.revision !== 2) return route.abort();
    draft.status = "APPROVED";
    draft.revision += 1;
    return ok(route, draft);
  });
  await go(page, "questions");
  const questions = panel(page, "questions");
  await click(button(questions, "Approve"));
  await click(button(dialog(page, "Approve test questions"), "Save and approve"));
  await expect(questions.getByText("Approved", { exact: true })).toBeVisible(timeout);
});

test("TC_TUI_24 shows the first-evaluation prompt with no runs", async ({ page }) => {
  await signIn(page, viewer);
  await go(page, "run");
  await expect(panel(page, "run").getByText("Run your first evaluation", { exact: true })).toBeVisible(timeout);
});

async function openDraftGeneralSettings(page) {
  await signIn(page);
  const name = "QA Benchmark Test Set";
  const draft = {
    ...profileVersion, profileId: profile.id, status: "DRAFT", revision: 1,
    definition: {
      sourceIds: [], scenarioCount: 16, repetitions: 2,
      scoring: { confirmed: false, threshold: null, taskWeights: { HAPPY_PATH: 1 } },
      judge: { generatorModel: "gemini-3.5-flash-lite", model: "gemini-3.1-flash-lite" },
    },
    cases: [],
  };
  await stubWorkspace(page, { profiles: [{ ...profile, name, versions: [draft] }] });
  await stub(page, "/profile-versions/" + draft.id, "GET", (route) => ok(route, draft));
  await go(page);
  await click(workflow(page).getByRole("tab", { name: "3 Test questions", exact: true }));
  const questions = panel(page, "questions");
  await expect(questions.getByText(name, { exact: true })).toBeVisible(timeout);
  await click(button(questions, "Settings"));
  const settings = dialog(page, "Test set settings");
  await click(settings.getByRole("tab", { name: "General", exact: true }));
  return settings;
}

test("TC_BSG_19 warns when the writer and grader use the same model", async ({ page }) => {
  const settings = await openDraftGeneralSettings(page);
  const model = { label: "Gemini 3.8 Flash" };
  await settings.getByRole("combobox", { name: /^AI that writes the questions/ }).selectOption(model);
  await settings.getByRole("combobox", { name: /^AI that grades the answers/ }).selectOption(model);
  await click(button(settings, "Close"));
  const message = "The AI that writes questions and the AI that grades must be different models. Change one in Settings.";
  await expect(panel(page, "questions").getByRole("alert").filter({ hasText: message })).toHaveText(message, timeout);
});

test("TC_BSG_20 shows the minimum and maximum question counts", async ({ page }) => {
  const settings = await openDraftGeneralSettings(page);
  const count = settings.getByRole("spinbutton", { name: "Number of questions", exact: true });
  await expect(count).toHaveAttribute("min", "4", timeout);
  await expect(count).toHaveAttribute("max", "60", timeout);
});

test("TC_SCR_20 opens Run and report from the empty grading review", async ({ page }) => {
  await signIn(page, viewer);
  await stubWorkspace(page, emptyWorkspace);
  await go(page);
  const projectUrl = new URL(page.url());
  await click(workflow(page).getByRole("tab", { name: "Check the grading AI", exact: true }));
  const review = panel(page, "review");
  await expect(review.getByText("Nothing to review yet", { exact: true })).toBeVisible(timeout);
  await click(button(review, "Go to run and report"));
  await expect(page).toHaveURL((url) =>
    url.pathname === projectUrl.pathname && url.searchParams.get("projectId") === project.id
    && url.searchParams.get("tab") === "trustworthiness" && url.searchParams.get("view") === "run", timeout);
});

test("TC_TUI_25 suggests the selected run ID in both export filenames", async ({ page }) => {
  const record = run("run-export");
  const report = await openReport(page, record, viewer);
  await stub(page, "/runs/" + record.id + "/report", "GET", (route) => {
    const format = new URL(route.request().url()).searchParams.get("format");
    if (format === "pdf") return route.fulfill({ contentType: "application/pdf", body: "%PDF-1.4\n%%EOF\n" });
    if (format === "json") return route.fulfill({ json: record });
    return route.abort();
  });
  for (const format of ["pdf", "json"]) {
    const download = page.waitForEvent("download", timeout);
    await click(button(report, "Download " + format.toUpperCase()));
    expect((await download).suggestedFilename()).toBe("chatbot-evaluation-" + record.id + "." + format);
  }
});

test("TC_TUI_26 keeps only the four most recently selected runs", async ({ page }) => {
  await signIn(page);
  const minutes = ["01", "02", "03", "04", "05"];
  await stubRuns(page, minutes.map((minute) => run("run-" + minute, {
    createdAt: "2026-05-01T10:" + minute + ":00Z",
  })));
  await go(page, "run");
  const compare = comparison(panel(page, "run"));
  await click(compare.locator("summary"));
  const choices = minutes.map((minute) => compare.getByRole("checkbox", {
    name: new RegExp("10:" + minute + " · 01/05/2026"),
  }));
  for (const choice of choices) {
    await expect(choice).toBeEnabled(timeout);
    await choice.check();
  }
  await expect(choices[0]).not.toBeChecked(timeout);
  for (const choice of choices.slice(1)) await expect(choice).toBeChecked(timeout);
});

test("TC_TUI_27 flags an unverified source quote in the trace", async ({ page }) => {
  const report = await openReport(page, run("run-unverified", {
    cases: [question("Refund period", "PASSED", undefined, {
      sourceQuote: "You can return any order within 45 days.", referenceUnverified: true,
    })],
  }));
  const documents = section(await trace(page, report), "From your documents");
  await expect(documents.getByText("Quote not found word for word", { exact: true })).toBeVisible(timeout);
});

test("TC_TUI_28 shows the permission error when a viewer saves a review", async ({ page }) => {
  const report = await openReport(page, run("run-viewer-review", {
    cases: [question("Refund period")],
  }), viewer);
  await fillReview(await trace(page, report));
  await expect(workspace(page).locator('[role="alert"]'))
    .toHaveText("Your role does not allow this action", timeout);
});

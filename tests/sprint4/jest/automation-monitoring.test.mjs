/** @jest-environment jsdom */
import { afterEach, beforeEach, expect, jest, test } from "@jest/globals";
import { setTimeout as delay } from "node:timers/promises";
import { TextDecoder, TextEncoder } from "node:util";
import { act, createElement as h, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { ToastProvider, useToast } from "../../../client/src/components/dashboard/ToastContext.jsx";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.TextEncoder ??= TextEncoder;
globalThis.TextDecoder ??= TextDecoder;

let container;
let root;

beforeEach(() => {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(async () => {
  try {
    await act(() => root.unmount());
    container.remove();
  } finally {
    jest.useRealTimers();
  }
});

function ToastFixture({ entries }) {
  const { showToast } = useToast();
  useEffect(() => {
    for (const entry of entries) showToast(entry);
  }, [entries, showToast]);
  return null;
}

async function mountToasts(entries) {
  await act(() => root.render(h(ToastProvider, null, h(ToastFixture, { entries }))));
}

const toastStatuses = () => [...container.querySelectorAll('[role="status"]')];
const toastTitles = () => toastStatuses().map((element) => element.querySelector("div:nth-child(2) > div").textContent);

test("TC_NT_01 renders the exact title and message for every toast variant", async () => {
  const entries = [
    { type: "success", title: "Run finished", message: "3 tests passed." },
    { type: "error", title: "Run failed", message: "1 test failed." },
    { type: "info", title: "Run queued", message: "Waiting for runner." },
    { type: "warning", title: "Run paused", message: "Runner is busy." },
  ];
  await mountToasts(entries);
  expect(toastStatuses().map((element) =>
    Array.from(element.querySelectorAll(":scope > div:nth-child(2) > div"), (line) => line.textContent),
  )).toEqual(
    entries.map(({ title, message }) => [title, message]),
  );
});

test("TC_NT_03 dismisses only the selected persistent toast", async () => {
  await mountToasts([{ title: "Run queued", duration: 0 }, { title: "Run finished", duration: 0 }]);
  const queued = toastStatuses().find((element) => element.textContent === "Run queued");
  await act(() => queued.querySelector('button[aria-label="Dismiss notification"]').click());
  for (let frame = 0; frame < 30 && toastTitles().includes("Run queued"); frame += 1) {
    await act(async () => { await delay(20); });
  }
  expect(toastTitles()).toEqual(["Run finished"]);
});

test("TC_NT_04 retains only the five most recent toast titles in order", async () => {
  await mountToasts(Array.from({ length: 7 }, (_, index) => ({ type: "info", title: "Run " + (index + 1), duration: 0 })));
  expect(toastTitles()).toEqual(["Run 3", "Run 4", "Run 5", "Run 6", "Run 7"]);
});

test("TC_NT_09 renders the failed coverage analysis error for the current project", async () => {
  const { MemoryRouter } = await import("react-router-dom");
  jest.unstable_mockModule("../../../client/src/contexts/RunningProcessContext.jsx", () => ({
    useRunningProcess: () => ({
      hasActiveProcess: false, recentlyCompleted: true,
      processes: {
        analysis: {
          type: "unit", projectId: "p1", error: "Unit test execution failed.", completedAt: Date.now(),
        },
        suggestion: {}, bulkApply: {},
      },
      clearOtherProjectProcesses: jest.fn(), dismissProcess: jest.fn(), dismissAll: jest.fn(),
    }),
  }));
  const { default: GlobalProcessIndicator } = await import("../../../client/src/components/GlobalProcessIndicator.jsx");
  await act(() => root.render(h(MemoryRouter, { initialEntries: ["/main-editor?projectId=p1"] },
    h(GlobalProcessIndicator))));
  expect(container.textContent).toContain("Coverage Analysis Error");
  expect(container.textContent).toContain("Unit test execution failed.");
});

test("TC_SL_06 changes the running row to Completed on the next 8000ms poll", async () => {
  const job = { id: "j1", projectId: "p1", type: "RUN_TESTS", createdAt: "2026-01-01T00:00:00Z" };
  const getProjectJobsApi = jest.fn()
    .mockResolvedValueOnce({ jobs: [{ ...job, status: "RUNNING" }] })
    .mockResolvedValue({ jobs: [{ ...job, status: "SUCCESS" }] });
  jest.unstable_mockModule("../../../client/src/services/job.service.js", () => ({
    getProjectJobsApi,
    getUserJobsApi: jest.fn(),
    cancelJobApi: jest.fn(),
    pauseJobApi: jest.fn(),
    resumeJobApi: jest.fn(),
    getJobDetailApi: jest.fn(),
  }));
  jest.unstable_mockModule("../../../client/src/services/project.service.js", () => ({
    getProjectEventsApi: jest.fn().mockResolvedValue({ success: true, data: { events: [] } }),
  }));
  const { default: JobQueue } = await import("../../../client/src/components/dashboard/JobQueue.jsx");
  jest.useFakeTimers();
  await act(() => root.render(h(JobQueue, { projectId: "p1" })));
  await act(async () => { await jest.advanceTimersByTimeAsync(0); });
  const taskQueueTab = [...container.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent.includes("Task Queue"));
  await act(() => taskQueueTab.click());
  const row = () => [...container.querySelectorAll("div.divide-y > div")]
    .find((element) => element.textContent.includes("#j1"));
  expect(row().textContent).toContain("Running");
  expect(getProjectJobsApi).toHaveBeenCalledTimes(1);
  await act(async () => { await jest.advanceTimersByTimeAsync(8_000); });
  expect(getProjectJobsApi).toHaveBeenNthCalledWith(2, "p1");
  expect(row().textContent).toContain("Completed");
});

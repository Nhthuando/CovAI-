/** @jest-environment jsdom */
import { expect, jest, test } from "@jest/globals";
import { act, createElement as h, useEffect } from "react";
import { createRoot } from "react-dom/client";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

jest.unstable_mockModule("framer-motion", () => ({
  AnimatePresence: ({ children }) => children,
  motion: {
    div: ({ layout, initial, animate, exit, transition, ...props }) => h("div", props),
  },
}));

const { ToastProvider, useToast } = await import("../../../client/src/components/dashboard/ToastContext.jsx");

function ToastFixture() {
  const { showToast } = useToast();
  useEffect(() => {
    showToast({ title: "Run finished", message: "3 tests passed." });
  }, [showToast]);
  return null;
}

test("TC_NT_02 removes a toast after the default 4500ms duration", async () => {
  jest.useFakeTimers();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const status = () => container.querySelector('[role="status"]');
  try {
    await act(() => root.render(h(ToastProvider, null, h(ToastFixture))));
    expect(status().textContent).toContain("Run finished");
    await act(() => { jest.advanceTimersByTime(4_500); });
    expect(status()).toBeNull();
  } finally {
    await act(() => root.unmount());
    container.remove();
    jest.useRealTimers();
  }
});

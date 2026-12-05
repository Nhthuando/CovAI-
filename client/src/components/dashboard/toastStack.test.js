import test from "node:test";
import assert from "node:assert/strict";
import { appendToastToStack, removeToastFromStack } from "./toastStack.js";

test("TC_NT_04: appendToastToStack retains Run 3 through Run 7 with non-empty titles when 7 toasts are shown", () => {
  let stack = [];
  for (let i = 1; i <= 7; i++) {
    stack = appendToastToStack(stack, {
      id: i,
      type: "info",
      title: `Run ${i}`,
      duration: 0,
    });
  }

  assert.deepEqual(
    stack.map((t) => t.title),
    ["Run 3", "Run 4", "Run 5", "Run 6", "Run 7"],
  );
  assert.ok(stack.every((t) => t.duration === 0 && t.type === "info"));
});

test("removeToastFromStack removes target id cleanly without mutating stack order", () => {
  let stack = [];
  for (let i = 1; i <= 5; i++) {
    stack = appendToastToStack(stack, { id: i, title: `Run ${i}`, duration: 0 });
  }
  const next = removeToastFromStack(stack, 3);
  assert.deepEqual(
    next.map((t) => t.title),
    ["Run 1", "Run 2", "Run 4", "Run 5"],
  );
});

/**
 * Pure toast stack helpers used by ToastProvider to keep the 5 most recent entries cleanly ordered.
 */

export const MAX_VISIBLE_TOASTS = 5;

/**
 * Appends a normalized toast to the stack and evicts the oldest items beyond `max`.
 * @param {Array<Record<string, any>>} prev
 * @param {Record<string, any>} toast
 * @param {number} [max]
 * @returns {Array<Record<string, any>>}
 */
export function appendToastToStack(prev = [], toast, max = MAX_VISIBLE_TOASTS) {
  const list = Array.isArray(prev) ? prev : [];
  if (!toast || typeof toast !== "object") return list;
  const normalized = {
    ...toast,
    type: toast.type || "info",
    title: toast.title != null ? String(toast.title) : "",
  };
  const next = [...list, normalized];
  return next.length > max ? next.slice(-max) : next;
}

/**
 * Removes a toast by ID without mutating the previous stack.
 * @param {Array<Record<string, any>>} prev
 * @param {number|string} id
 * @returns {Array<Record<string, any>>}
 */
export function removeToastFromStack(prev = [], id) {
  return (Array.isArray(prev) ? prev : []).filter((t) => t.id !== id);
}

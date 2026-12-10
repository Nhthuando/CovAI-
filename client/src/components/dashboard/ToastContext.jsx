import { createContext, useContext, useState, useCallback, useRef, useEffect } from "react";
import { AnimatePresence } from "framer-motion";
import Toast from "./Toast.jsx";
import { appendToastToStack, removeToastFromStack } from "./toastStack.js";
import { publishOtherTask } from "../../lib/floatingJobQueuePrefs.js";

const ToastContext = createContext(null);

let toastIdCounter = 0;

export function ToastProvider({ children }) {
  const parentCtx = useContext(ToastContext);
  const [toasts, setToasts] = useState([]);
  const timersRef = useRef({});

  const removeToast = useCallback((id) => {
    if (timersRef.current[id]) {
      clearTimeout(timersRef.current[id]);
      delete timersRef.current[id];
    }
    setToasts((prev) => removeToastFromStack(prev, id));
  }, []);

  const showToast = useCallback(
    ({ type = "info", title, message, duration = 4500, queue = true }) => {
      const id = ++toastIdCounter;
      const toast = { id, type, title, message, duration };

      setToasts((prev) => appendToastToStack(prev, toast));

      if (queue) {
        publishOtherTask({
          id: `other-toast-${id}`,
          localLabel: title || "Notification",
          localDescription: message || "Workspace notification",
          message: message || title || "Workspace notification",
          status: type === "error" ? "FAILED" : "SUCCESS",
          progress: 100,
          createdAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
        });
      }

      if (duration > 0) {
        timersRef.current[id] = setTimeout(() => removeToast(id), duration);
      }

      return id;
    },
    [removeToast]
  );

  // Single bottom-right stack: also render toasts requested through the window "showToast" event
  // (dispatched by NotificationCenter / NotificationProvider) so no second container overlaps this one.
  useEffect(() => {
    if (parentCtx) return undefined;
    const handleShowToast = (event) => {
      const { title, message, type, duration } = event.detail || {};
      showToast({ title, message, type, duration });
    };
    window.addEventListener("showToast", handleShowToast);
    return () => window.removeEventListener("showToast", handleShowToast);
  }, [parentCtx, showToast]);

  // If already inside a global ToastProvider, pass children through without mounting a duplicate fixed container
  if (parentCtx) {
    return children;
  }

  return (
    <ToastContext.Provider value={{ showToast, addToast: showToast, removeToast }}>
      {children}

      {/* Toast Container — fixed bottom-right, 10px gap, click-through */}
      <div
        style={{
          position: "fixed",
          bottom: 48,
          right: 24,
          zIndex: 9999,
          display: "flex",
          flexDirection: "column",
          alignItems: "flex-end",
          gap: 10,
          pointerEvents: "none",
          maxWidth: 380,
          width: "calc(100vw - 48px)",
        }}
      >
        <AnimatePresence mode="popLayout">
          {toasts.map((toast) => (
            <Toast
              key={toast.id}
              toast={toast}
              onClose={() => {
                removeToast(toast.id);
              }}
            />
          ))}
        </AnimatePresence>
      </div>
    </ToastContext.Provider>
  );
}

const FALLBACK_TOAST_CTX = {
  showToast: () => null,
  addToast: () => null,
  removeToast: () => {},
};

export function useToast() {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    console.warn("[ToastContext] useToast called outside ToastProvider; using no-op fallback.");
    return FALLBACK_TOAST_CTX;
  }
  return ctx;
}


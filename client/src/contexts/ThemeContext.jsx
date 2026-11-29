import { createContext, useCallback, useContext, useEffect, useState } from "react";

const VALID_THEMES = new Set(["light", "dark", "system"]);

function readSavedTheme() {
  if (typeof window === "undefined") return "dark";
  try {
    const saved = localStorage.getItem("covai_theme");
    return VALID_THEMES.has(saved) ? saved : "dark";
  } catch (err) {
    console.error("[ThemeContext] Failed to read saved theme:", err);
    return "dark";
  }
}

function resolveThemeValue(themeValue) {
  if (themeValue === "system") {
    if (typeof window === "undefined") return "dark";
    return window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  }
  return themeValue === "light" ? "light" : "dark";
}

function applyThemeToDom(resolved, { disableTransitions = false } = {}) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;

  if (disableTransitions) {
    root.classList.add("theme-switching");
  }

  root.setAttribute("data-theme", resolved);
  root.classList.toggle("dark", resolved === "dark");
  root.style.colorScheme = resolved;

  const themeColorMeta = document.querySelector('meta[name="theme-color"]');
  if (themeColorMeta) {
    themeColorMeta.setAttribute(
      "content",
      resolved === "light" ? "#f8fafc" : "#07080a",
    );
  }

  if (disableTransitions) {
    // Force style recalc so all CSS custom properties repaint synchronously before re-enabling transitions
    void root.offsetHeight;
    window.requestAnimationFrame(() => {
      root.classList.remove("theme-switching");
    });
  }
}

const ThemeContext = createContext({
  theme: "dark",
  setTheme: () => {},
  resolvedTheme: "dark",
});

export function ThemeProvider({ children }) {
  const [theme, setThemeState] = useState(readSavedTheme);
  const [resolvedTheme, setResolvedTheme] = useState(() =>
    resolveThemeValue(readSavedTheme()),
  );

  const setTheme = useCallback((newTheme) => {
    const next = VALID_THEMES.has(newTheme) ? newTheme : "dark";
    const resolved = resolveThemeValue(next);

    // Apply DOM theme attributes synchronously so the color palette switches instantly on click
    applyThemeToDom(resolved, { disableTransitions: true });

    try {
      localStorage.setItem("covai_theme", next);
    } catch (err) {
      console.error("[ThemeContext] Failed to persist theme:", err);
    }

    setThemeState(next);
    setResolvedTheme(resolved);
  }, []);

  useEffect(() => {
    const syncTheme = (disableTransitions = false) => {
      const current = resolveThemeValue(theme);
      applyThemeToDom(current, { disableTransitions });
      setResolvedTheme((prev) => (prev === current ? prev : current));
    };

    syncTheme(false);

    if (theme === "system") {
      const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
      const handler = () => syncTheme(true);
      mediaQuery.addEventListener("change", handler);
      return () => mediaQuery.removeEventListener("change", handler);
    }
  }, [theme]);

  return (
    <ThemeContext.Provider value={{ theme, setTheme, resolvedTheme }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error("useTheme must be used within a ThemeProvider");
  }
  return context;
}

import { Sun, Moon, Monitor } from "lucide-react";
import { useTheme } from "../../contexts/ThemeContext";

export function ThemeSelector({ className = "", compact = false }) {
  const { theme, setTheme, resolvedTheme } = useTheme();

  const options = [
    { id: "light", label: "Light", icon: Sun },
    { id: "dark", label: "Dark", icon: Moon },
    { id: "system", label: "System", icon: Monitor },
  ];

  if (compact) {
    // Direct 1-click toggle between light and dark based on the active resolved theme
    const nextTheme = resolvedTheme === "dark" ? "light" : "dark";
    const ActiveIcon = resolvedTheme === "light" ? Sun : Moon;
    const actionLabel =
      nextTheme === "light" ? "Switch to light mode" : "Switch to dark mode";

    return (
      <button
        type="button"
        onClick={() => setTheme(nextTheme)}
        title={actionLabel}
        aria-label={actionLabel}
        aria-pressed={resolvedTheme === "light"}
        className={`w-8 h-8 rounded-[var(--radius-sm)] flex items-center justify-center border border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-text-secondary)] hover:text-[var(--color-text)] hover:bg-[var(--color-surface-secondary)] transition-colors duration-150 active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-[var(--color-focus)] cursor-pointer ${className}`}
      >
        <ActiveIcon className="w-4 h-4" />
      </button>
    );
  }

  return (
    <div
      role="group"
      aria-label="Theme selection"
      className={`inline-flex items-center p-0.5 rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-surface)] ${className}`}
    >
      {options.map((opt) => {
        const Icon = opt.icon;
        const isActive = theme === opt.id;
        return (
          <button
            key={opt.id}
            type="button"
            onClick={() => setTheme(opt.id)}
            aria-pressed={isActive}
            aria-label={`${opt.label} theme`}
            title={`${opt.label} theme`}
            className={`flex items-center justify-center px-2 py-1 rounded-[var(--radius-sm)] text-xs font-medium transition-colors cursor-pointer ${
              isActive
                ? "bg-[var(--color-surface-secondary)] text-[var(--color-text)] border border-[var(--color-border)]"
                : "text-[var(--color-text-muted)] hover:text-[var(--color-text)] border border-transparent"
            }`}
          >
            <Icon className="w-3.5 h-3.5 mr-1" />
            <span className="hidden sm:inline">{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export default ThemeSelector;

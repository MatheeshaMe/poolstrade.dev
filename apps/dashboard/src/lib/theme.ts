import { useCallback, useEffect, useState } from "react";

export type Theme = "dark" | "light";

const KEY = "rh-launchpad-theme";

/**
 * Dark is the default when nothing is stored — this dashboard is built to sit
 * open all day, and `prefers-color-scheme` is not consulted for the initial
 * value on purpose: a lot of people run a light OS and still want a dark
 * trading screen. An explicit choice, once made, always wins.
 */
export function readStoredTheme(): Theme {
  try {
    const v = localStorage.getItem(KEY);
    if (v === "light" || v === "dark") return v;
  } catch {
    /* private mode / storage disabled */
  }
  return "dark";
}

export function applyTheme(theme: Theme) {
  document.documentElement.setAttribute("data-theme", theme);
}

export function useTheme() {
  const [theme, setTheme] = useState<Theme>(readStoredTheme);

  useEffect(() => {
    applyTheme(theme);
    try {
      localStorage.setItem(KEY, theme);
    } catch {
      /* ignore */
    }
    // Enables the colour transition only after the first paint, so loading the
    // page in dark mode does not visibly cross-fade from light.
    const id = window.setTimeout(
      () => document.documentElement.setAttribute("data-theme-ready", ""),
      50,
    );
    return () => window.clearTimeout(id);
  }, [theme]);

  const toggle = useCallback(
    () => setTheme((t) => (t === "dark" ? "light" : "dark")),
    [],
  );

  return { theme, toggle };
}

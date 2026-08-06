import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { applyTheme, readStoredTheme } from "./lib/theme";
import "./styles.css";

/**
 * Two products, one build.
 *
 * VITE_LANDING_ONLY=true  -> waitlist page only. This is what poolstrade.dev
 *                            serves while the indexer runs on a laptop and
 *                            there is nothing public to point a dashboard at.
 * unset / anything else   -> the full dashboard, which is what `npm run
 *                            dashboard` gives you locally. Unchanged.
 *
 * The branches are dynamic imports against a literal, not a runtime `if`
 * around two static imports. Vite replaces `import.meta.env.VITE_LANDING_ONLY`
 * with a string constant at build time, so Rollup can prove one side is dead
 * and drops it — the production bundle does not merely hide App.tsx, it never
 * contains it. Verified by grepping the built assets for dashboard-only
 * strings; see apps/dashboard/README.md.
 */
const root = createRoot(document.getElementById("root")!);

// Applied before first paint so the page never flashes the wrong theme.
applyTheme(readStoredTheme());

// `.then` rather than top-level await: TLA is not available in Vite's default
// browser target (chrome87/safari14/es2020) and building with it fails outright.
if (import.meta.env.VITE_LANDING_ONLY === "true") {
  void import("./Landing").then(({ Landing }) => {
    document.title =
      "poolstrade — launch analytics for Uniswap on Robinhood Chain";
    root.render(
      <StrictMode>
        <Landing />
      </StrictMode>,
    );
  });
} else {
  void import("./App").then(({ default: App }) => {
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  });
}

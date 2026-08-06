/// <reference types="vite/client" />

interface ImportMetaEnv {
  /**
   * "true" builds the waitlist landing page instead of the dashboard.
   * Set on Vercel; unset locally so `npm run dashboard` stays the dashboard.
   */
  readonly VITE_LANDING_ONLY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

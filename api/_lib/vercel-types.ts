/**
 * Minimal structural types for the Vercel Node runtime.
 *
 * Declared locally instead of importing from `@vercel/node` on purpose. That
 * package is types-only, but having it in `dependencies` makes Vercel resolve
 * it as the function BUILDER rather than using its built-in one, and a version
 * skew against the deploying CLI fails inside the builder — surfacing as
 * "Cannot read properties of undefined (reading 'readFile')" with no useful
 * stack. Moving it to devDependencies fixes that but leaves the build depending
 * on dev deps being installed. Declaring the two interfaces here removes the
 * package from the deploy path completely.
 *
 * Only the members these handlers actually use are declared.
 */

export type VercelRequest = {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
};

export type VercelResponse = {
  status(code: number): VercelResponse;
  setHeader(name: string, value: string): void;
  send(body: string): void;
  json(body: unknown): void;
  end(body?: string): void;
};

import type { VercelRequest, VercelResponse } from "./_lib/vercel-types.js";
import { healthPayload } from "./_lib/graphql-proxy.js";

export default function handler(_req: VercelRequest, res: VercelResponse): void {
  const payload = healthPayload();
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.status(payload.ok ? 200 : 503).json(payload);
}

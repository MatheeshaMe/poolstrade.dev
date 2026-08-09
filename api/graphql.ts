import type { VercelRequest, VercelResponse } from "./_lib/vercel-types.js";
import { handleGraphqlProxy } from "./_lib/graphql-proxy.js";

/**
 * Node serverless function (not Edge) — most reliable with Vite on Vercel.
 * Browser calls POST /api/graphql; token stays in ENVIO_ADMIN_SECRET.
 */
export default async function handler(
  req: VercelRequest,
  res: VercelResponse,
): Promise<void> {
  const host =
    (req.headers["x-forwarded-host"] as string) ||
    (req.headers.host as string) ||
    "localhost";
  const proto = (req.headers["x-forwarded-proto"] as string) || "https";
  const url = `${proto}://${host}${req.url || "/api/graphql"}`;

  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) headers.set(key, value.join(","));
    else headers.set(key, value);
  }

  let body: string | undefined;
  if (req.method !== "GET" && req.method !== "HEAD") {
    if (typeof req.body === "string") body = req.body;
    else if (req.body !== undefined && req.body !== null)
      body = JSON.stringify(req.body);
    else body = "";
  }

  const request = new Request(url, {
    method: req.method || "POST",
    headers,
    body,
  });

  const response = await handleGraphqlProxy(request);

  res.status(response.status);
  response.headers.forEach((value, key) => {
    const k = key.toLowerCase();
    if (k === "transfer-encoding" || k === "content-encoding") return;
    res.setHeader(key, value);
  });
  const text = await response.text();
  res.send(text);
}

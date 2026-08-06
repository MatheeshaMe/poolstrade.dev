import type { VercelRequest, VercelResponse } from "./_lib/vercel-types.js";

/**
 * Waitlist signup -> Supabase.
 *
 * Server-side rather than calling Supabase from the browser, for two reasons
 * that both matter:
 *
 *  1. The key never ships to a visitor. Supabase's anon key is designed to be
 *     public and RLS is the real control, but "designed to be public" is not a
 *     reason to publish it when nothing requires you to.
 *  2. No CSP change. The browser posts same-origin to /api/waitlist, so
 *     `connect-src 'self'` in vercel.json keeps working untouched. Calling
 *     supabase.co directly from the page would need the CSP widened to a third
 *     party on every route.
 *
 * Required env (Vercel -> Settings -> Environment Variables):
 *   SUPABASE_URL       https://<project-ref>.supabase.co
 *   SUPABASE_ANON_KEY  the anon/publishable key
 *
 * Table + RLS live in supabase/waitlist.sql.
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL_LEN = 254; // RFC 5321
const TABLE = "waitlist";

type Body = { email?: unknown; company?: unknown; source?: unknown };

export default async function handler(
  req: VercelRequest,
  res: VercelResponse,
): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const url = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const key = (process.env.SUPABASE_ANON_KEY || "").trim();
  if (!url || !key) {
    // Deliberately vague to the caller, explicit in the log: a visitor should
    // not learn which env var an operator forgot.
    console.error(
      "waitlist: SUPABASE_URL and/or SUPABASE_ANON_KEY are not set on this deployment",
    );
    res.status(503).json({ error: "Waitlist is not configured yet." });
    return;
  }

  let body: Body;
  try {
    body = (typeof req.body === "string" ? JSON.parse(req.body) : req.body) as Body;
  } catch {
    res.status(400).json({ error: "Invalid JSON" });
    return;
  }

  // Honeypot. The form field is off-canvas, so a human never fills it. Answer
  // 200 rather than an error: a bot that gets a clear rejection learns to
  // retry without it, one that gets a success just leaves.
  if (typeof body?.company === "string" && body.company.trim() !== "") {
    res.status(200).json({ ok: true });
    return;
  }

  const email = String(body?.email ?? "").trim().toLowerCase();
  if (!email || email.length > MAX_EMAIL_LEN || !EMAIL_RE.test(email)) {
    res.status(400).json({ error: "That doesn't look like an email." });
    return;
  }

  try {
    const upstream = await fetch(`${url}/rest/v1/${TABLE}`, {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        // Do not echo the inserted row back. The anon role has no select
        // permission by design (see waitlist.sql), and asking for a
        // representation it cannot read turns a successful insert into a 401.
        Prefer: "return=minimal",
      },
      body: JSON.stringify({
        email,
        source: typeof body?.source === "string" ? body.source.slice(0, 60) : "landing",
      }),
    });

    if (upstream.ok) {
      res.status(200).json({ ok: true, already: false });
      return;
    }

    const text = await upstream.text();

    // 23505 = unique_violation. Already signed up is a success from the
    // visitor's point of view, and saying so beats an error they cannot act on.
    if (upstream.status === 409 || text.includes("23505")) {
      res.status(200).json({ ok: true, already: true });
      return;
    }

    console.error(`waitlist: supabase ${upstream.status} ${text.slice(0, 400)}`);
    res.status(502).json({ error: "Could not save that. Try again in a moment." });
  } catch (err) {
    console.error(
      `waitlist: ${err instanceof Error ? err.message : "upstream request failed"}`,
    );
    res.status(502).json({ error: "Could not save that. Try again in a moment." });
  }
}

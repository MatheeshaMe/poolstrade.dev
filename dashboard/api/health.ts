import { readProxyEnv } from "../server/graphql-proxy";

export const config = {
  runtime: "edge",
};

export default async function handler(): Promise<Response> {
  const env = readProxyEnv();
  const configured = Boolean(env.token);

  return new Response(
    JSON.stringify({
      ok: configured,
      endpointConfigured: /^https:\/\/api\.goldsky\.com\//.test(env.endpoint),
      // Never return the token or full private path secrets beyond what's public.
      service: "launchpad-dashboard",
    }),
    {
      status: configured ? 200 : 503,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}

import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
// Single source of truth, shared with the deployed Vercel functions in /api.
// This file previously imported a byte-identical copy at apps/dashboard/api/,
// so local dev and production ran two separately-maintained proxies.
import {
  handleGraphqlProxy,
  healthPayload,
  readProxyEnv,
  type ProxyEnv,
} from "../../api/_lib/graphql-proxy";

function envFromVite(mode: string): ProxyEnv {
  const fileEnv = loadEnv(mode, process.cwd(), "");
  // Must forward every variable the proxy understands, including the provider
  // switch — otherwise local dev silently runs a different indexer than the
  // .env.local asks for.
  const pick = (k: string) => fileEnv[k] || process.env[k];
  return readProxyEnv({
    INDEXER_PROVIDER: pick("INDEXER_PROVIDER"),
    GOLDSKY_API_TOKEN: pick("GOLDSKY_API_TOKEN"),
    GOLDSKY_ENDPOINT: pick("GOLDSKY_ENDPOINT"),
    ENVIO_ENDPOINT: pick("ENVIO_ENDPOINT"),
    ENVIO_ADMIN_SECRET: pick("ENVIO_ADMIN_SECRET"),
    ALLOWED_ORIGINS: pick("ALLOWED_ORIGINS"),
  });
}

function localGraphqlProxy(mode: string): Plugin {
  return {
    name: "local-graphql-proxy",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const path = req.url?.split("?")[0];
        if (path !== "/api/graphql" && path !== "/api/health") {
          next();
          return;
        }

        try {
          const env = envFromVite(mode);

          if (path === "/api/health") {
            const payload = healthPayload(env);
            res.statusCode = payload.ok ? 200 : 503;
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            res.setHeader("Cache-Control", "no-store");
            res.end(JSON.stringify(payload));
            return;
          }

          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const body = Buffer.concat(chunks);
          const host = req.headers.host || "127.0.0.1";
          const request = new Request(`http://${host}${path}`, {
            method: req.method || "POST",
            headers: {
              "Content-Type":
                (req.headers["content-type"] as string) || "application/json",
              Origin: (req.headers.origin as string) || "",
              "Content-Length": String(body.length),
            },
            body:
              req.method === "GET" || req.method === "HEAD" ? undefined : body,
          });

          const response = await handleGraphqlProxy(request, env);
          res.statusCode = response.status;
          response.headers.forEach((value, key) => {
            res.setHeader(key, value);
          });
          res.end(Buffer.from(await response.arrayBuffer()));
        } catch (err) {
          res.statusCode = 500;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.end(
            JSON.stringify({
              error: err instanceof Error ? err.message : "Proxy failure",
            }),
          );
        }
      });
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [react(), localGraphqlProxy(mode)],
  server: {
    port: 5173,
    host: "127.0.0.1",
  },
  build: {
    sourcemap: false,
  },
}));

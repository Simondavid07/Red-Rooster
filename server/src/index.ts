// Red Rooster — plain Bun HTTP server (Render version).
//
// Serves:
//   GET  /                     the built React client (client/dist)
//   GET  /api/health           { ok: true }
//   POST /api/<action>         JSON body = action args, validated with zod.
//                              Returns the action result, or
//                              { error: "<message>" } with status 400.
//   GET  /uploads/<key>        product images uploaded from Admin.
//   Any other GET path          SPA fallback to index.html.
//
// Start:  bun run server/src/index.ts   (PORT env var, default 3000)
// Build client first:  bun run build

import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Actions, orderSignal } from "./actions";
import { DB_LABEL, getUpload, migrate } from "./db";

await migrate();

const DIST_DIR = resolve(dirname(new URL(import.meta.url).pathname), "../../client/dist");
const INDEX_HTML = join(DIST_DIR, "index.html");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function mimeFor(path: string): string {
  const ext = path.slice(path.lastIndexOf(".")).toLowerCase();
  return MIME[ext] ?? "application/octet-stream";
}

function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extra,
    },
  });
}

// Only the public GitHub Pages site may call this API cross-origin from a
// browser; the backend's own pages are same-origin. Requests with no
// Origin (curl, health checks, the order monitor) still work, rate-limited.
const ALLOWED_ORIGINS = new Set(["https://simondavid07.github.io"]);

function corsHeaders(req: Request, url: URL): Record<string, string> | null {
  const origin = req.headers.get("origin");
  if (!origin || origin === url.origin) return {};
  // Behind the host proxy the request URL can be internal http while the
  // browser Origin is the public https host. Same host = same-origin.
  try {
    const originHost = new URL(origin).host;
    const host = req.headers.get("x-forwarded-host") || req.headers.get("host");
    if (host && originHost === host) return {};
  } catch { /* malformed Origin falls through to the allowlist */ }
  if (!ALLOWED_ORIGINS.has(origin)) return null; // foreign browser origin
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

// Basic in-memory abuse limit for public actions (per client IP, sliding
// 10-minute window). Deliberately generous for real customers; it stops
// scripted order/payment spam without a paid service or extra table.
const RATE_LIMITS: Record<string, number> = {
  // Keyed by the direct connection IP only (never a client-supplied
  // x-forwarded-for, which is spoofable). Behind the host proxy that IP
  // may be shared, so limits are generous; they bound scripted spam,
  // they are not per-customer quotas.
  createUpiPickupOrder: 30,
  placeOrder: 30,
  submitEnquiry: 30,
  getUpiPayment: 60,
  submitUpiRef: 60,
  trackOrder: 120,
};
const rateHits = new Map<string, number[]>();
function rateLimited(action: string, ip: string): boolean {
  const limit = RATE_LIMITS[action];
  if (!limit) return false;
  const now = Date.now();
  const key = `${action}:${ip}`;
  const hits = (rateHits.get(key) ?? []).filter((t) => now - t < 10 * 60 * 1000);
  if (hits.length >= limit) { rateHits.set(key, hits); return true; }
  hits.push(now);
  rateHits.set(key, hits);
  if (rateHits.size > 5000) rateHits.clear(); // bound memory on free tier
  return false;
}

const PORT = Number(process.env.PORT || 3000);

const server = Bun.serve({
  port: PORT,
  hostname: "0.0.0.0",
  async fetch(req, srv) {
    const url = new URL(req.url);
    const path = decodeURIComponent(url.pathname);
    const cors = path.startsWith("/api/") ? corsHeaders(req, url) : {};
    if (cors === null) return json({ error: "Origin not allowed." }, 403);
    if (path.startsWith("/api/") && req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    // ---- health ---------------------------------------------------------
    if (path === "/api/health" && req.method === "GET") {
      return json({ ok: true });
    }

    // Privacy-safe signal that changes when a new order is saved.
    // It contains no order count or customer data.
    if (path === "/api/order-signal" && req.method === "GET") {
      return new Response(JSON.stringify({ signal: await orderSignal() }), {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    // ---- API ------------------------------------------------------------
    if (path.startsWith("/api/") && req.method === "POST") {
      const name = path.slice("/api/".length);
      const action = (Actions as Record<string, { request: { parse: (v: unknown) => unknown }; handler: (a: never) => Promise<unknown> }>)[name];
      if (!action) return json({ error: `Unknown action: ${name}` }, 404, cors);
      const ip = srv.requestIP(req)?.address || "unknown";
      if (rateLimited(name, ip)) {
        return json({ error: "Too many attempts. Please wait a few minutes and try again." }, 429, cors);
      }
      // Admin image uploads are the only large bodies; checkout is tiny.
      const maxBody = name.startsWith("admin") ? 8 * 1024 * 1024 : 32 * 1024;
      if (Number(req.headers.get("content-length") || 0) > maxBody) {
        return json({ error: "Request too large." }, 413, cors);
      }
      let body: unknown = {};
      try {
        if (req.headers.get("content-type")?.includes("application/json")) {
          // Stream with a hard cap so chunked bodies without a
          // content-length cannot bypass the size limit.
          const reader = req.body?.getReader();
          const chunks: Uint8Array[] = [];
          let size = 0;
          if (reader) {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              size += value.byteLength;
              if (size > maxBody) {
                await reader.cancel().catch(() => {});
                return json({ error: "Request too large." }, 413, cors);
              }
              chunks.push(value);
            }
          }
          const text = new TextDecoder().decode(
            chunks.reduce((acc, c) => { const out = new Uint8Array(acc.length + c.length); out.set(acc); out.set(c, acc.length); return out; }, new Uint8Array()),
          );
          body = text ? JSON.parse(text) : {};
        }
      } catch {
        return json({ error: "Request body must be valid JSON." }, 400, cors);
      }
      try {
        const args = action.request.parse(body) as never;
        const result = await action.handler(args);
        return json(result, 200, cors);
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "Something went wrong. Please try again.";
        return json({ error: message }, 400, cors);
      }
    }

    // ---- uploaded product images ----------------------------------------
    // In Turso mode these come from the `blobs` table in the hosted
    // database; in local file mode they come from DATA_DIR/uploads.
    if (path.startsWith("/uploads/") && req.method === "GET") {
      const upload = await getUpload(path.slice("/uploads/".length));
      if (!upload) return new Response("Not found", { status: 404 });
      return new Response(upload.data, {
        headers: { "Content-Type": upload.mimeType },
      });
    }

    // ---- static client + SPA fallback ------------------------------------
    if (req.method === "GET") {
      const filePath = join(DIST_DIR, path === "/" ? "index.html" : path);
      const safe = resolve(filePath);
      if (safe.startsWith(DIST_DIR) && existsSync(safe) && statSync(safe).isFile()) {
        return new Response(Bun.file(safe), { headers: { "Content-Type": mimeFor(safe) } });
      }
      if (existsSync(INDEX_HTML)) {
        return new Response(Bun.file(INDEX_HTML), {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
      return new Response("Client not built yet. Run `bun run build` first.", { status: 500 });
    }

    return new Response("Method not allowed", { status: 405 });
  },
});

console.log(`Red Rooster listening on http://localhost:${server.port}`);
console.log(`Database: ${DB_LABEL}`);

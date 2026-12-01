/** Hosting guards: CORS allowlist, security headers, rate limiting, JSON error handling. */
import type { CorsOptions } from "cors";
import type { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from "express";

const TAURI_ORIGINS = ["tauri://localhost", "http://tauri.localhost"];
const DEV_ORIGINS = ["http://localhost:1420", "http://127.0.0.1:1420"];

const isProd = () => process.env.NODE_ENV === "production";

export function corsOptions(): CorsOptions {
  const configured = process.env.CORS_ORIGINS?.split(",").map((o) => o.trim()).filter(Boolean);
  const allowed = new Set(configured?.length ? configured : [...TAURI_ORIGINS, ...(isProd() ? [] : DEV_ORIGINS)]);
  return {
    // No Origin = non-browser client (Rust backend, Stripe). A disallowed origin gets no CORS headers.
    origin: (origin, cb) => cb(null, origin === undefined || allowed.has(origin)),
    allowedHeaders: ["Authorization", "Content-Type"],
  };
}

/** TRUST_PROXY: hop count ("1"), "true"/"false", or any value Express accepts ("loopback"). Unset = don't trust. */
export function parseTrustProxy(v: string | undefined): boolean | number | string {
  const s = v?.trim();
  if (!s || s === "false") return false;
  if (s === "true") return true;
  return /^\d+$/.test(s) ? Number(s) : s;
}

export const securityHeaders: RequestHandler = (_req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  });
  if (isProd()) res.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  next();
};

// ponytail: per-process memory; needs a shared store (e.g. the SQLite DB or Redis) if more than one server process runs.
const allBuckets: Map<string, { count: number; resetAt: number }>[] = [];

/** Test helper: forget all rate-limit state. */
export function resetRateLimits() {
  for (const m of allBuckets) m.clear();
}

export function rateLimit({ windowMs, max, name }: { windowMs: number; max: number; name: string }): RequestHandler {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  allBuckets.push(buckets);
  // Unref'd sweep keeps memory bounded by the number of IPs seen within one window.
  setInterval(() => {
    const now = Date.now();
    for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
  }, windowMs).unref();
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const key = `${name}:${req.ip}`;
    let b = buckets.get(key);
    if (b == null || b.resetAt <= now) buckets.set(key, (b = { count: 0, resetAt: now + windowMs }));
    if (++b.count > max) {
      const retryAfterSec = Math.ceil((b.resetAt - now) / 1000);
      res.set("Retry-After", String(retryAfterSec));
      return res.status(429).json({ error: "rate_limited", retryAfterSec });
    }
    return next();
  };
}

export const notFound: RequestHandler = (_req, res) => {
  res.status(404).json({ error: "not_found" });
};

export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err?.type === "entity.too.large") return res.status(413).json({ error: "payload_too_large" });
  if (err?.type === "entity.parse.failed") return res.status(400).json({ error: "invalid_json" });
  console.error("[fretflow-server] unhandled error", req.method, req.path, err);
  return res.status(500).json({ error: "internal_error" });
};

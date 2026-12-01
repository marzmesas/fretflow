import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

process.env.FRETFLOW_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "fretflow-guards-"));
process.env.NODE_ENV = "test";
delete process.env.CORS_ORIGINS;
delete process.env.RESEND_API_KEY;
process.env.AUTH_DEV_LOG_CODES = "true";

const { app } = await import("./index.js");
const { resetRateLimits } = await import("./http-guards.js");

let server: Server;
let base: string;
beforeAll(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
  fs.rmSync(process.env.FRETFLOW_DATA_DIR!, { recursive: true, force: true });
});
beforeEach(resetRateLimits);

const post = (p: string, body: string, headers: Record<string, string> = {}) =>
  fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });

describe("http guards", () => {
  it("CORS: allowed origin echoed, disallowed not, no Origin fine", async () => {
    const ok = await fetch(`${base}/health`, { headers: { Origin: "tauri://localhost" } });
    expect(ok.headers.get("access-control-allow-origin")).toBe("tauri://localhost");
    const bad = await fetch(`${base}/health`, { headers: { Origin: "https://evil.example" } });
    expect(bad.headers.get("access-control-allow-origin")).toBeNull();
    expect((await fetch(`${base}/health`)).status).toBe(200);
  });

  it("sets security headers and hides x-powered-by", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'none'");
    expect(res.headers.get("strict-transport-security")).toBeNull();
    expect(res.headers.get("x-powered-by")).toBeNull();
  });

  it("rate limits /auth/start at 10/min, never /health", async () => {
    for (let i = 0; i < 10; i++) {
      const r = await post("/api/v1/auth/start", JSON.stringify({ email: `rl${i}@example.com` }));
      expect(r.status).not.toBe(429);
    }
    const limited = await post("/api/v1/auth/start", JSON.stringify({ email: "rl11@example.com" }));
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await limited.json()).toMatchObject({ error: "rate_limited" });
    for (let i = 0; i < 20; i++) expect((await fetch(`${base}/health`)).status).toBe(200);
  });

  it("returns JSON for invalid JSON and unknown routes", async () => {
    const bad = await post("/api/v1/auth/verify", "{nope");
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "invalid_json" });
    const missing = await fetch(`${base}/nope`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "not_found" });
  });
});

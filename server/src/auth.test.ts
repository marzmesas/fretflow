import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

process.env.FRETFLOW_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "fretflow-auth-"));
delete process.env.RESEND_API_KEY;
process.env.NODE_ENV = "test";
process.env.AUTH_DEV_LOG_CODES = "true";

const auth = await import("./auth.js");
const { app } = await import("./index.js");

let n = 0;
const freshEmail = () => `user${++n}@example.com`;
const info = vi.spyOn(console, "info").mockImplementation(() => {});

async function start(email: string): Promise<string> {
  expect((await auth.startEmailSignIn(email)).status).toBe("sent");
  return /: (\d{6})$/.exec(String(info.mock.calls.at(-1)?.[0]))![1]!;
}

async function startAfterCooldown(email: string): Promise<string> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 61_000);
  return start(email);
}

beforeEach(() => vi.useRealTimers());
afterAll(() => fs.rmSync(process.env.FRETFLOW_DATA_DIR!, { recursive: true, force: true }));

describe("email code auth", () => {
  it("issues a session that resolves, then revokes", async () => {
    const email = freshEmail();
    const code = await start(email);
    const res = auth.verifyEmailSignIn({ email, code })!;
    expect(res.sessionToken).toMatch(/^sess_/);
    expect(auth.resolveSession(res.sessionToken)?.email).toBe(email);
    auth.revokeSession(res.sessionToken);
    expect(auth.resolveSession(res.sessionToken)).toBeNull();
  });

  it("burns the code after 5 wrong attempts", async () => {
    const email = freshEmail();
    const code = await start(email);
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) expect(auth.verifyEmailSignIn({ email, code: wrong })).toBeNull();
    expect(auth.verifyEmailSignIn({ email, code })).toBeNull();
  });

  it("rejects expired codes", async () => {
    const email = freshEmail();
    const code = await start(email);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + auth.CODE_TTL_MS + 1);
    expect(auth.verifyEmailSignIn({ email, code })).toBeNull();
  });

  it("codes are single use", async () => {
    const email = freshEmail();
    const code = await start(email);
    expect(auth.verifyEmailSignIn({ email, code })).not.toBeNull();
    expect(auth.verifyEmailSignIn({ email, code })).toBeNull();
  });

  it("rate limits a second start within 60s", async () => {
    const email = freshEmail();
    await start(email);
    expect(await auth.startEmailSignIn(email)).toMatchObject({ status: "rate_limited" });
  });

  it("caps wrong codes per email per hour across resends", async () => {
    const email = freshEmail();
    vi.useFakeTimers({ toFake: ["Date"] });
    let code = "";
    for (let round = 0; round < 2; round++) {
      code = await start(email);
      const wrong = code === "000000" ? "111111" : "000000";
      for (let i = 0; i < 5; i++) auth.verifyEmailSignIn({ email, code: wrong });
      vi.setSystemTime(Date.now() + auth.START_COOLDOWN_MS + 1);
    }
    // 10 failures in the hour: further starts are refused until the window passes.
    expect(await auth.startEmailSignIn(email)).toMatchObject({ status: "rate_limited" });
    vi.setSystemTime(Date.now() + 60 * 60_000);
    code = await start(email);
    expect(auth.verifyEmailSignIn({ email, code })).not.toBeNull();
  });

  it("keeps the saved display name when signing in without one", async () => {
    const email = freshEmail();
    auth.verifyEmailSignIn({ email, code: await start(email), displayName: "Ana" });
    const again = auth.verifyEmailSignIn({ email, code: await startAfterCooldown(email) })!;
    expect(again.displayName).toBe("Ana");
  });

  it("does not log codes unless AUTH_DEV_LOG_CODES=true", async () => {
    process.env.AUTH_DEV_LOG_CODES = "false";
    try {
      expect(await auth.startEmailSignIn(freshEmail())).toMatchObject({ status: "unavailable" });
    } finally {
      process.env.AUTH_DEV_LOG_CODES = "true";
    }
  });

  it("expired sessions stop resolving", async () => {
    const email = freshEmail();
    const res = auth.verifyEmailSignIn({ email, code: await start(email) })!;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(res.sessionExpiresAtUnixMs + 1);
    expect(auth.resolveSession(res.sessionToken)).toBeNull();
  });
});

describe("requireAuth over HTTP", () => {
  let server: ReturnType<typeof app.listen>;
  let base: string;
  beforeAll(async () => {
    server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  it("401s without a token and ignores a forged accountId", async () => {
    expect((await fetch(`${base}/api/v1/profile`)).status).toBe(401);
    const email = freshEmail();
    const s = auth.verifyEmailSignIn({ email, code: await start(email) })!;
    const res = await fetch(`${base}/api/v1/profile?accountId=acct_forged&email=evil@example.com`, {
      headers: { Authorization: `Bearer ${s.sessionToken}` },
    });
    expect(res.status).toBe(200);
    // a forged identity would resolve to no stored account (400); 200 proves the session's identity won.
  });
});

import {
  createHash,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";
import {
  deleteSession,
  findSession,
  getStoredAccount as getStoredAccountById,
  recordSignedInAccount,
  saveSession,
  type StoredAccountRecord,
} from "./account-store.js";

export type AuthSignInResponse = {
  schemaVersion: 1;
  authKind: "email";
  accountId: string;
  email: string;
  displayName: string | null;
  signedInAtUnixMs: number;
  entitlements: string[];
  sessionToken: string;
  sessionExpiresAtUnixMs: number;
};

export type StartResult =
  | { status: "sent"; expiresInSec: number }
  | { status: "invalid_email" }
  | { status: "rate_limited"; retryAfterSec: number }
  | { status: "unavailable" };

export const CODE_TTL_MS = 10 * 60_000;
export const START_COOLDOWN_MS = 60_000;
export const MAX_ATTEMPTS = 5;
/** Wrong codes allowed per email per hour, across resends, so a new code every minute can't be brute-forced. */
export const MAX_FAILURES_PER_HOUR = 10;
const FAILURE_WINDOW_MS = 60 * 60_000;
const SESSION_TTL_MS = 30 * 86_400_000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type PendingCode = { codeHash: Buffer; expiresAt: number; attempts: number; issuedAt: number };
// ponytail: in-memory, single process; a restart just means requesting a new code.
const pendingCodes = new Map<string, PendingCode>();
const failures = new Map<string, { count: number; windowStart: number }>();

function failureCount(email: string, now: number): number {
  const f = failures.get(email);
  if (f == null || now - f.windowStart >= FAILURE_WINDOW_MS) {
    failures.delete(email);
    return 0;
  }
  return f.count;
}

function recordFailure(email: string, now: number): void {
  const count = failureCount(email, now);
  failures.set(email, { count: count + 1, windowStart: failures.get(email)?.windowStart ?? now });
}

const sha256 = (v: string) => createHash("sha256").update(v).digest();

function normalizedEmail(email: unknown): string | null {
  const e = typeof email === "string" ? email.trim().toLowerCase() : "";
  return e.length <= 254 && EMAIL_PATTERN.test(e) ? e : null;
}

function buildAccountId(email: string): string {
  return `acct_${createHash("sha256").update(email).digest("hex").slice(0, 12)}`;
}

function defaultEntitlements(): string[] {
  return ["remote:auth", "remote:profile", "remote:catalog", "remote:billing"];
}

/** Returns true when the code was delivered (or logged in dev). */
async function deliverCode(email: string, code: string): Promise<boolean> {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.AUTH_EMAIL_FROM;
  if (key && from) {
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from,
          to: [email],
          subject: "Your Fretflow sign-in code",
          text: `Your Fretflow sign-in code is ${code}. It expires in 10 minutes.`,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) console.error("[fretflow-server] email provider returned", res.status);
      return res.ok;
    } catch (e) {
      console.error("[fretflow-server] email delivery failed:", e instanceof Error ? e.message : e);
      return false;
    }
  }
  // Fail closed: without an email provider, codes are only printed when explicitly enabled for local dev.
  if (process.env.AUTH_DEV_LOG_CODES !== "true" || process.env.NODE_ENV === "production") return false;
  console.info(`[fretflow-server] dev sign-in code for ${email}: ${code}`);
  return true;
}

export async function startEmailSignIn(rawEmail: unknown): Promise<StartResult> {
  const email = normalizedEmail(rawEmail);
  if (email == null) return { status: "invalid_email" };
  const now = Date.now();
  if (failureCount(email, now) >= MAX_FAILURES_PER_HOUR) {
    const windowStart = failures.get(email)?.windowStart ?? now;
    return { status: "rate_limited", retryAfterSec: Math.ceil((windowStart + FAILURE_WINDOW_MS - now) / 1000) };
  }
  const prior = pendingCodes.get(email);
  if (prior != null && now - prior.issuedAt < START_COOLDOWN_MS) {
    return {
      status: "rate_limited",
      retryAfterSec: Math.ceil((START_COOLDOWN_MS - (now - prior.issuedAt)) / 1000),
    };
  }
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  // Reserve the slot before the await so concurrent starts hit the cooldown.
  pendingCodes.set(email, { codeHash: sha256(code), expiresAt: now + CODE_TTL_MS, attempts: 0, issuedAt: now });
  if (!(await deliverCode(email, code))) {
    pendingCodes.delete(email);
    return { status: "unavailable" };
  }
  return { status: "sent", expiresInSec: CODE_TTL_MS / 1000 };
}

export function verifyEmailSignIn(payload: unknown): AuthSignInResponse | null {
  if (payload == null || typeof payload !== "object") return null;
  const req = payload as { email?: unknown; code?: unknown; displayName?: unknown };
  const email = normalizedEmail(req.email);
  if (email == null || typeof req.code !== "string") return null;
  const pending = pendingCodes.get(email);
  if (pending == null) return null;
  if (failureCount(email, Date.now()) >= MAX_FAILURES_PER_HOUR) {
    pendingCodes.delete(email);
    return null;
  }
  if (pending.expiresAt <= Date.now()) {
    pendingCodes.delete(email);
    return null;
  }
  if (!timingSafeEqual(sha256(req.code.trim()), pending.codeHash)) {
    recordFailure(email, Date.now());
    if (++pending.attempts >= MAX_ATTEMPTS) pendingCodes.delete(email);
    return null;
  }
  pendingCodes.delete(email);

  const displayName =
    typeof req.displayName === "string" && req.displayName.trim() !== ""
      ? req.displayName.trim()
      : null;
  const now = Date.now();
  const accountId = buildAccountId(email);
  const entitlements = defaultEntitlements();
  const account = recordSignedInAccount({ accountId, email, displayName, entitlements, signedInAtUnixMs: now });
  const sessionToken = `sess_${randomBytes(32).toString("base64url")}`;
  const sessionExpiresAtUnixMs = now + SESSION_TTL_MS;
  saveSession({ tokenHash: sha256(sessionToken).toString("hex"), accountId, expiresAtUnixMs: sessionExpiresAtUnixMs });
  return {
    schemaVersion: 1,
    authKind: "email",
    accountId,
    email,
    displayName: account.displayName,
    signedInAtUnixMs: now,
    entitlements,
    sessionToken,
    sessionExpiresAtUnixMs,
  };
}

export function revokeSession(token: string): void {
  deleteSession(sha256(token).toString("hex"));
}

export function resolveSession(token: string): Pick<StoredAccountRecord, "accountId" | "email"> | null {
  const session = findSession(sha256(token).toString("hex"));
  if (session == null) return null;
  const account = getStoredAccountById(session.accountId);
  return account == null ? null : { accountId: account.accountId, email: account.email };
}

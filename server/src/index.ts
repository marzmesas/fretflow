/**
 * Fretflow API: health, auth, account sync, the DB-backed subscription for the desktop app,
 * and the Stripe webhook (applied only when verified with STRIPE_WEBHOOK_SECRET).
 */
import { sentryEnabled } from "./sentry.js";
import * as Sentry from "@sentry/node";
import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import { fileURLToPath } from "node:url";
import Stripe from "stripe";
import { getStoredSubscription, listOwnedOfferIds, openAccountStore, startBackupSchedule } from "./account-store.js";
import { isAnalyticsBatchV1 } from "./analytics.js";
import { resolveSession, revokeSession, startEmailSignIn, verifyEmailSignIn } from "./auth.js";
import {
  createBillingPortalPayload,
  createCheckoutSessionPayload,
} from "./billing.js";
import { buildMockCatalogPayload } from "./catalog.js";
import {
  corsOptions,
  errorHandler,
  notFound,
  parseTrustProxy,
  rateLimit,
  securityHeaders,
} from "./http-guards.js";
import { applyStripeEvent } from "./stripe-events.js";
import {
  buildPreviewUserProfilePayload,
  getCurrentUserProfilePayload,
  saveUserProfilePayload,
} from "./profile.js";
import {
  getCurrentRemoteLibraryState,
  saveRemoteLibraryState,
} from "./library-state.js";
import { applyRemoteLibraryMutationBatch } from "./library-mutations.js";
import {
  getCurrentRemoteProgressState,
  saveRemoteProgressState,
} from "./progress-state.js";

const PORT = Number(process.env.PORT) || 8787;
const stripeSecret = process.env.STRIPE_SECRET_KEY;
const stripe = stripeSecret ? new Stripe(stripeSecret) : null;

function bearerToken(req: Request): string | null {
  const m = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
  return m?.[1] ?? null;
}

/** Overwrites any client-supplied identity with the authenticated account's. Run after express.json. */
function requireAuth(req: Request, res: Response, next: NextFunction) {
  const token = bearerToken(req);
  const identity = token == null ? null : resolveSession(token);
  if (identity == null) return res.status(401).json({ error: "unauthorized" });
  req.query.accountId = identity.accountId;
  req.query.email = identity.email;
  if (req.body != null && typeof req.body === "object") {
    req.body.accountId = identity.accountId;
    req.body.email = identity.email;
  }
  return next();
}

export const app = express();

app.disable("x-powered-by");
// Behind a load balancer set TRUST_PROXY, or every client shares the proxy's IP (and rate limit).
app.set("trust proxy", parseTrustProxy(process.env.TRUST_PROXY));
app.use(securityHeaders);
app.use(cors(corsOptions()));
app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "fretflow-server", version: "0.1.0" });
});

const authStartLimit = rateLimit({ windowMs: 60_000, max: 10, name: "auth-start" });
const authVerifyLimit = rateLimit({ windowMs: 60_000, max: 30, name: "auth-verify" });
const apiLimit = rateLimit({ windowMs: 60_000, max: 300, name: "api" });
app.post("/api/v1/auth/start", authStartLimit);
app.post("/api/v1/auth/verify", authVerifyLimit);
app.use("/api/v1", (req, res, next) =>
  req.method === "POST" && (req.path === "/auth/start" || req.path === "/auth/verify") ? next() : apiLimit(req, res, next),
);

const SUBSCRIPTION_STATUSES = new Set(["active", "trialing", "past_due", "canceling", "canceled", "none"]);

/** Dev-only MOCK_* subscription override; never applies in production. */
function mockSubscription(): { status: string; tier: string | null; validUntilUnixMs: number | null } | null {
  const mockStatus = process.env.MOCK_SUBSCRIPTION_STATUS?.trim().toLowerCase() ?? "";
  if (process.env.NODE_ENV === "production" || mockStatus === "") return null;
  const days = Number(process.env.MOCK_VALID_UNTIL_DAYS ?? "0");
  return {
    status: SUBSCRIPTION_STATUSES.has(mockStatus) ? mockStatus : "none",
    tier: process.env.MOCK_TIER?.trim() || null,
    validUntilUnixMs: Number.isFinite(days) && days !== 0 ? Date.now() + days * 86_400_000 : null,
  };
}

/** Desktop app sync target: the signed-in account's subscription and owned one-time offers. */
app.get("/api/v1/subscription", requireAuth, (req, res) => {
  const accountId = String(req.query.accountId);
  const sub = getStoredSubscription(accountId);
  res.json({
    schemaVersion: 1,
    ...(mockSubscription() ?? {
      status: sub?.status ?? "none",
      tier: sub?.tier ?? null,
      validUntilUnixMs: sub?.validUntilUnixMs ?? null,
    }),
    ownedOfferIds: listOwnedOfferIds(accountId),
  });
});

/** Metadata-only catalog seed for frontend migration away from hardcoded catalog access. */
app.get("/api/v1/catalog", (_req, res) => {
  res.json(buildMockCatalogPayload());
});

app.get("/api/v1/profile", requireAuth, (req, res) => {
  const payload = getCurrentUserProfilePayload({
    accountId: typeof req.query.accountId === "string" ? req.query.accountId : undefined,
    email: typeof req.query.email === "string" ? req.query.email : undefined,
  });
  if (payload == null) {
    return res.status(400).json({ error: "Invalid remote profile identity" });
  }
  return res.json(payload);
});

app.post("/api/v1/auth/start", express.json({ limit: "32kb" }), async (req, res) => {
  const result = await startEmailSignIn(req.body?.email);
  switch (result.status) {
    case "sent":
      return res.status(202).json({ schemaVersion: 1, sent: true, expiresInSec: result.expiresInSec });
    case "invalid_email":
      return res.status(400).json({ error: "invalid_email" });
    case "rate_limited":
      return res.status(429).json({ error: "rate_limited", retryAfterSec: result.retryAfterSec });
    default:
      return res.status(503).json({ error: "email_delivery_unavailable" });
  }
});

app.post("/api/v1/auth/verify", express.json({ limit: "32kb" }), (req, res) => {
  const payload = verifyEmailSignIn(req.body);
  if (payload == null) return res.status(401).json({ error: "invalid_code" });
  return res.json(payload);
});

app.post("/api/v1/auth/sign-out", (req, res) => {
  const token = bearerToken(req);
  if (token != null) revokeSession(token);
  return res.status(204).end();
});

app.post("/api/v1/profile/seed-preview", express.json({ limit: "32kb" }), (req, res) => {
  const payload = buildPreviewUserProfilePayload(req.body);
  if (payload == null) {
    return res.status(400).json({ error: "Invalid remote profile seed payload" });
  }
  return res.json(payload);
});

app.put("/api/v1/profile", express.json({ limit: "32kb" }), requireAuth, (req, res) => {
  const payload = saveUserProfilePayload(req.body);
  if (payload == null) {
    return res.status(400).json({ error: "Invalid remote profile payload" });
  }
  if (payload.status === "conflict") {
    return res.status(409).json(payload.currentProfile);
  }
  return res.json(payload.profile);
});

app.get("/api/v1/library-state", requireAuth, (req, res) => {
  const payload = getCurrentRemoteLibraryState({
    accountId: typeof req.query.accountId === "string" ? req.query.accountId : undefined,
    email: typeof req.query.email === "string" ? req.query.email : undefined,
  });
  if (payload == null) {
    return res.status(400).json({ error: "Invalid remote library identity" });
  }
  return res.json(payload);
});

app.put("/api/v1/library-state", express.json({ limit: "64kb" }), requireAuth, (req, res) => {
  const payload = saveRemoteLibraryState(req.body);
  if (payload == null) {
    return res.status(400).json({ error: "Invalid remote library payload" });
  }
  if (payload.status === "conflict") {
    return res.status(409).json(payload.currentState);
  }
  return res.json(payload.state);
});

app.post("/api/v1/library-state/mutations", express.json({ limit: "64kb" }), requireAuth, (req, res) => {
  const payload = applyRemoteLibraryMutationBatch(req.body);
  if (payload == null) {
    return res.status(400).json({ error: "Invalid remote library mutation payload" });
  }
  if (payload.status === "conflict") {
    return res.status(409).json(payload.currentState);
  }
  return res.json(payload.state);
});

app.get("/api/v1/progress-state", requireAuth, (req, res) => {
  const payload = getCurrentRemoteProgressState({
    accountId: typeof req.query.accountId === "string" ? req.query.accountId : undefined,
    email: typeof req.query.email === "string" ? req.query.email : undefined,
  });
  if (payload == null) {
    return res.status(400).json({ error: "Invalid remote progress identity" });
  }
  return res.json(payload);
});

app.put("/api/v1/progress-state", express.json({ limit: "256kb" }), requireAuth, (req, res) => {
  const payload = saveRemoteProgressState(req.body);
  if (payload == null) {
    return res.status(400).json({ error: "Invalid remote progress payload" });
  }
  if (payload.status === "conflict") {
    return res.status(409).json(payload.currentState);
  }
  return res.json(payload.state);
});

app.post("/api/v1/analytics/batch", express.json({ limit: "256kb" }), (req, res) => {
  if (!isAnalyticsBatchV1(req.body)) {
    return res.status(400).json({ error: "Invalid analytics batch payload" });
  }
  console.info(
    "[fretflow-server] analytics batch:",
    req.body.batchId,
    `events=${req.body.events.length}`,
  );
  return res.json({
    schemaVersion: 1,
    received: true,
    batchId: req.body.batchId,
    acceptedEvents: req.body.events.length,
  });
});

app.post("/api/v1/billing/checkout-session", express.json({ limit: "32kb" }), requireAuth, async (req, res) => {
  try {
    const payload = await createCheckoutSessionPayload(req.body, stripe);
    return res.json(payload);
  } catch (e) {
    console.error("[fretflow-server] billing checkout failed", e);
    Sentry.captureException(e);
    return res.status(502).json({ error: "billing_provider_error" });
  }
});

app.post("/api/v1/billing/recovery-session", express.json({ limit: "32kb" }), requireAuth, async (req, res) => {
  try {
    const payload = await createBillingPortalPayload(req.body, stripe);
    return res.json(payload);
  } catch (e) {
    console.error("[fretflow-server] billing recovery failed", e);
    Sentry.captureException(e);
    return res.status(502).json({ error: "billing_provider_error" });
  }
});

app.post(
  "/api/stripe/webhook",
  express.raw({ type: "application/json" }),
  (req, res) => {
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!webhookSecret) {
      if (process.env.NODE_ENV === "production") {
        // Fail closed: a 503 keeps Stripe retrying instead of acknowledging payments we never applied.
        console.error("[fretflow-server] STRIPE_WEBHOOK_SECRET unset in production — refusing webhook");
        return res.status(503).json({ error: "Webhook secret not configured" });
      }
      // Unverified payloads are untrusted: this path only logs and never writes to the database.
      console.warn("[fretflow-server] STRIPE_WEBHOOK_SECRET unset — webhook not verified or applied (dev only)");
      try {
        const parsed = JSON.parse(req.body.toString());
        console.info("[fretflow-server] stripe webhook (unsigned dev):", parsed?.type ?? "?");
      } catch {
        console.info("[fretflow-server] stripe webhook (unsigned dev): non-json body");
      }
      return res.json({ received: true, verified: false });
    }
    if (!stripe) {
      return res.status(503).json({ error: "STRIPE_SECRET_KEY required for verified webhooks" });
    }
    const sig = req.headers["stripe-signature"];
    if (typeof sig !== "string") {
      return res.status(400).json({ error: "Missing stripe-signature" });
    }
    let event: Stripe.Event;
    try {
      event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.warn("[fretflow-server] webhook signature failed:", msg);
      return res.status(400).json({ error: "Invalid signature" });
    }
    try {
      const result = applyStripeEvent(event);
      console.info("[fretflow-server] stripe event:", event.type, event.id, result);
      return res.json({ received: true, verified: true, type: event.type, result });
    } catch (e) {
      // Nothing was recorded; a 500 makes Stripe redeliver.
      console.error("[fretflow-server] stripe event failed:", event.type, event.id, e);
      Sentry.captureException(e, { tags: { stripeEventType: event.type }, extra: { stripeEventId: event.id } });
      return res.status(500).json({ error: "Webhook processing failed" });
    }
  },
);

app.use(notFound);
if (sentryEnabled) Sentry.setupExpressErrorHandler(app);
app.use(errorHandler);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Open the store (and run any accounts.json import) before listening, so a failed import stops startup.
  openAccountStore();
  startBackupSchedule((e) => {
    console.error("[fretflow-server] backup failed", e);
    Sentry.captureException(e);
  });
  app.listen(PORT, () => {
    console.info(`[fretflow-server] listening on http://127.0.0.1:${PORT}`);
  });
}

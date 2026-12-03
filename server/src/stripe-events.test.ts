import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import Stripe from "stripe";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

process.env.FRETFLOW_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "fretflow-stripe-"));
delete process.env.RESEND_API_KEY;
delete process.env.MOCK_SUBSCRIPTION_STATUS;
process.env.NODE_ENV = "test";
process.env.AUTH_DEV_LOG_CODES = "true";
process.env.STRIPE_SECRET_KEY = "sk_test_dummy";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_secret";
process.env.STRIPE_PRICE_PRO_MONTHLY = "price_pro";
process.env.STRIPE_PRICE_BLUES_PACK = "price_blues";

const auth = await import("./auth.js");
const store = await import("./account-store.js");
const { applyStripeEvent, mapSubscriptionStatus } = await import("./stripe-events.js");
const { app } = await import("./index.js");

const info = vi.spyOn(console, "info").mockImplementation(() => {});
vi.spyOn(console, "warn").mockImplementation(() => {});
afterAll(() => fs.rmSync(process.env.FRETFLOW_DATA_DIR!, { recursive: true, force: true }));

let n = 0;
const nextId = (prefix: string) => `${prefix}_${++n}`;

async function signIn(): Promise<{ accountId: string; token: string; customerId: string }> {
  const email = `buyer${++n}@example.com`;
  expect((await auth.startEmailSignIn(email)).status).toBe("sent");
  const code = /: (\d{6})$/.exec(String(info.mock.calls.at(-1)?.[0]))![1]!;
  const s = auth.verifyEmailSignIn({ email, code })!;
  const customerId = nextId("cus");
  store.assignStripeCustomerId(s.accountId, customerId);
  return { accountId: s.accountId, token: s.sessionToken, customerId };
}

const PERIOD_END = 1_900_000_000;

function subEvent(
  type: "created" | "updated" | "deleted",
  customer: string,
  sub: Partial<Stripe.Subscription>,
  created: number,
  id = nextId("evt"),
): Stripe.Event {
  return {
    id,
    object: "event",
    type: `customer.subscription.${type}`,
    created,
    data: {
      object: {
        id: "sub_1",
        object: "subscription",
        customer,
        status: "active",
        cancel_at_period_end: false,
        cancel_at: null,
        current_period_end: PERIOD_END,
        items: { object: "list", data: [{ price: { id: "price_pro" } }] },
        ...sub,
      },
    },
  } as unknown as Stripe.Event;
}

function checkoutEvent(session: Record<string, unknown>, type = "checkout.session.completed"): Stripe.Event {
  return {
    id: nextId("evt"),
    object: "event",
    type,
    created: 1_700_000_000,
    data: {
      object: {
        id: nextId("cs"),
        object: "checkout.session",
        mode: "payment",
        payment_status: "paid",
        created: 1_700_000_000,
        customer: null,
        metadata: {},
        ...session,
      },
    },
  } as unknown as Stripe.Event;
}

describe("applyStripeEvent", () => {
  it("maps Stripe subscription statuses", () => {
    const table: [Stripe.Subscription.Status, boolean, string][] = [
      ["active", false, "active"],
      ["active", true, "canceling"],
      ["trialing", false, "trialing"],
      ["past_due", false, "past_due"],
      ["unpaid", false, "past_due"],
      ["canceled", false, "canceled"],
      ["incomplete_expired", false, "canceled"],
      ["incomplete", false, "none"],
      ["paused", false, "none"],
    ];
    for (const [status, cancelAtPeriodEnd, expected] of table) {
      expect(mapSubscriptionStatus({ status, cancel_at_period_end: cancelAtPeriodEnd })).toBe(expected);
    }
  });

  it("canceling uses cancel_at as valid until", async () => {
    const { accountId, customerId } = await signIn();
    applyStripeEvent(subEvent("updated", customerId, { cancel_at_period_end: true, cancel_at: 1_800_000_000 }, 10));
    expect(store.getStoredSubscription(accountId)).toMatchObject({
      status: "canceling",
      tier: "pro",
      validUntilUnixMs: 1_800_000_000_000,
    });
  });

  it("applies the same event once", async () => {
    const { accountId, customerId } = await signIn();
    const event = subEvent("created", customerId, {}, 10);
    expect(applyStripeEvent(event)).toBe("applied");
    // Simulate a later state change, then redeliver the first event: it must not reapply.
    applyStripeEvent(subEvent("updated", customerId, { status: "past_due" }, 20));
    expect(applyStripeEvent(event)).toBe("duplicate");
    expect(store.getStoredSubscription(accountId)?.status).toBe("past_due");
  });

  it("ignores an older event delivered after a newer one", async () => {
    const { accountId, customerId } = await signIn();
    applyStripeEvent(subEvent("updated", customerId, { status: "past_due" }, 20));
    expect(applyStripeEvent(subEvent("created", customerId, {}, 10))).toBe("applied");
    expect(store.getStoredSubscription(accountId)).toMatchObject({ status: "past_due", stripeEventCreated: 20 });
    applyStripeEvent(subEvent("updated", customerId, {}, 20)); // equal timestamp wins
    expect(store.getStoredSubscription(accountId)?.status).toBe("active");
  });

  it("deleted -> canceled", async () => {
    const { accountId, customerId } = await signIn();
    applyStripeEvent(subEvent("created", customerId, {}, 10));
    applyStripeEvent(subEvent("deleted", customerId, { status: "active" }, 30));
    expect(store.getStoredSubscription(accountId)?.status).toBe("canceled");
  });

  it("an old subscription ending does not revoke a newer live one", async () => {
    const { accountId, customerId } = await signIn();
    applyStripeEvent(subEvent("created", customerId, { id: "sub_new" }, 10));
    applyStripeEvent(subEvent("deleted", customerId, { id: "sub_old", status: "canceled" }, 30));
    expect(store.getStoredSubscription(accountId)).toMatchObject({ status: "active", stripeSubscriptionId: "sub_new" });
  });

  it("records a paid one-time checkout, resolving by customer then metadata", async () => {
    const a = await signIn();
    applyStripeEvent(checkoutEvent({ customer: a.customerId, metadata: { offerId: "blues_pack" } }));
    expect(store.listOwnedOfferIds(a.accountId)).toEqual(["blues_pack"]);

    const b = await signIn();
    applyStripeEvent(
      checkoutEvent({ customer: "cus_unlinked", metadata: { offerId: "fingerstyle_pack", accountId: b.accountId } }),
    );
    expect(store.listOwnedOfferIds(b.accountId)).toEqual(["fingerstyle_pack"]);

    // Unpaid, subscription-mode and unknown offers record nothing.
    applyStripeEvent(checkoutEvent({ customer: b.customerId, payment_status: "unpaid", metadata: { offerId: "blues_pack" } }));
    applyStripeEvent(checkoutEvent({ customer: b.customerId, mode: "subscription", metadata: { offerId: "blues_pack" } }));
    applyStripeEvent(checkoutEvent({ customer: b.customerId, metadata: { offerId: "pro" } }));
    expect(store.listOwnedOfferIds(b.accountId)).toEqual(["fingerstyle_pack"]);
  });

  it("records a delayed payment once async_payment_succeeded arrives", async () => {
    const a = await signIn();
    const session = { id: nextId("cs"), customer: a.customerId, metadata: { offerId: "blues_pack" } };
    applyStripeEvent(checkoutEvent({ ...session, payment_status: "unpaid" }));
    expect(store.listOwnedOfferIds(a.accountId)).toEqual([]);
    applyStripeEvent(checkoutEvent(session, "checkout.session.async_payment_succeeded"));
    applyStripeEvent(checkoutEvent(session, "checkout.session.async_payment_succeeded")); // redelivery under a new event id
    expect(store.listOwnedOfferIds(a.accountId)).toEqual(["blues_pack"]);
  });

  it("refuses a second checkout for a pack the account already owns", async () => {
    const { createCheckoutSessionPayload } = await import("./billing.js");
    const a = await signIn();
    applyStripeEvent(checkoutEvent({ customer: a.customerId, metadata: { offerId: "blues_pack" } }));
    const res = await createCheckoutSessionPayload(
      { schemaVersion: 1, offerId: "blues_pack", accountId: a.accountId, email: store.getStoredAccount(a.accountId)!.email },
      new Stripe("sk_test_dummy"),
    );
    expect(res).toMatchObject({ status: "blocked", reason: "already_owned" });
  });

  it("acknowledges an unknown customer without writing anything", () => {
    const event = subEvent("created", "cus_nobody", {}, 10);
    expect(applyStripeEvent(event)).toBe("unknown_account");
    const recorded = store.openAccountStore().prepare("SELECT 1 FROM stripe_events WHERE event_id = ?").get(event.id);
    expect(recorded).toBeUndefined();
    expect(
      applyStripeEvent(checkoutEvent({ customer: "cus_nobody", metadata: { offerId: "blues_pack", accountId: "acct_x" } })),
    ).toBe("unknown_account");
  });

  it("rolls back the event record when processing throws", async () => {
    const { customerId } = await signIn();
    const event = subEvent("created", customerId, {}, 10);
    (event.data.object as { items: unknown }).items = { get data(): never { throw new Error("boom"); } };
    expect(() => applyStripeEvent(event)).toThrow("boom");
    expect(store.openAccountStore().prepare("SELECT 1 FROM stripe_events WHERE event_id = ?").get(event.id)).toBeUndefined();
  });
});

describe("subscription + webhook over HTTP", () => {
  let server: ReturnType<typeof app.listen>;
  let base: string;
  const stripe = new Stripe("sk_test_dummy");
  beforeAll(async () => {
    server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  const getSub = (token?: string) =>
    fetch(`${base}/api/v1/subscription`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  const postWebhook = (payload: string, signature: string) =>
    fetch(`${base}/api/stripe/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "stripe-signature": signature },
      body: payload,
    });

  it("401s without a token", async () => {
    const res = await getSub();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("serves none for an account without a subscription", async () => {
    const { token } = await signIn();
    expect(await (await getSub(token)).json()).toEqual({
      schemaVersion: 1,
      status: "none",
      tier: null,
      validUntilUnixMs: null,
      ownedOfferIds: [],
    });
  });

  it("a signed subscription.created event is served as active", async () => {
    const { token, customerId } = await signIn();
    const payload = JSON.stringify(subEvent("created", customerId, {}, 10));
    const res = await postWebhook(payload, stripe.webhooks.generateTestHeaderString({ payload, secret: "whsec_test_secret" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ verified: true, result: "applied" });
    expect(await (await getSub(token)).json()).toEqual({
      schemaVersion: 1,
      status: "active",
      tier: "pro",
      validUntilUnixMs: PERIOD_END * 1000,
      ownedOfferIds: [],
    });
  });

  it("rejects a bad signature", async () => {
    const { token, customerId } = await signIn();
    const payload = JSON.stringify(subEvent("created", customerId, {}, 10));
    const sig = stripe.webhooks.generateTestHeaderString({ payload, secret: "whsec_wrong" });
    expect((await postWebhook(payload, sig)).status).toBe(400);
    expect((await (await getSub(token)).json()).status).toBe("none");
  });

  it("the unsigned dev path never writes", async () => {
    const { token, customerId } = await signIn();
    delete process.env.STRIPE_WEBHOOK_SECRET;
    try {
      const payload = JSON.stringify(subEvent("created", customerId, {}, 10));
      expect(await (await postWebhook(payload, "")).json()).toEqual({ received: true, verified: false });
    } finally {
      process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_secret";
    }
    expect((await (await getSub(token)).json()).status).toBe("none");
  });

  it("refuses webhooks in production when the secret is missing, so Stripe retries", async () => {
    const { customerId } = await signIn();
    const env = process.env.NODE_ENV;
    delete process.env.STRIPE_WEBHOOK_SECRET;
    process.env.NODE_ENV = "production";
    try {
      const payload = JSON.stringify(subEvent("created", customerId, {}, 10));
      expect((await postWebhook(payload, "")).status).toBe(503);
    } finally {
      process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_secret";
      process.env.NODE_ENV = env;
    }
  });

  it("MOCK_* overrides outside production only", async () => {
    const { token } = await signIn();
    process.env.MOCK_SUBSCRIPTION_STATUS = "active";
    try {
      expect((await (await getSub(token)).json()).status).toBe("active");
      process.env.NODE_ENV = "production";
      expect((await (await getSub(token)).json()).status).toBe("none");
    } finally {
      delete process.env.MOCK_SUBSCRIPTION_STATUS;
      process.env.NODE_ENV = "test";
    }
  });
});

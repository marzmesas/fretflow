import type Stripe from "stripe";
import {
  addStoredPurchase,
  applyStripeEventOnce,
  findAccountIdByStripeCustomerId,
  getStoredAccount,
  getStoredSubscription,
  upsertStoredSubscription,
} from "./account-store.js";
import { isOneTimeOfferId, offerIdForPriceId } from "./billing.js";

export type SubscriptionStatus = "active" | "trialing" | "past_due" | "canceling" | "canceled" | "none";

export type ApplyStripeEventResult = "applied" | "duplicate" | "unknown_account";

const LIVE_STATUSES = new Set<SubscriptionStatus>(["active", "trialing", "past_due", "canceling"]);

class UnknownAccount extends Error {}

function customerId(customer: string | { id: string } | null): string | null {
  return typeof customer === "string" ? customer : (customer?.id ?? null);
}

export function mapSubscriptionStatus(sub: Pick<Stripe.Subscription, "status" | "cancel_at_period_end">): SubscriptionStatus {
  switch (sub.status) {
    case "active":
      return sub.cancel_at_period_end ? "canceling" : "active";
    case "trialing":
      return "trialing";
    case "past_due":
    case "unpaid":
      return "past_due";
    case "canceled":
    case "incomplete_expired":
      return "canceled";
    default:
      return "none";
  }
}

/** Period end in ms. Pinned API 2025-02-24.acacia has it on the subscription; newer API versions moved it to items. */
function periodEndSec(sub: Stripe.Subscription): number | null {
  const item = sub.items?.data?.[0] as { current_period_end?: number } | undefined;
  return sub.current_period_end ?? item?.current_period_end ?? null;
}

function applySubscription(event: Stripe.Event, sub: Stripe.Subscription): void {
  const custId = customerId(sub.customer);
  const accountId = custId == null ? null : findAccountIdByStripeCustomerId(custId);
  if (accountId == null) throw new UnknownAccount(`customer ${custId ?? "?"}`);
  const status = event.type === "customer.subscription.deleted" ? "canceled" : mapSubscriptionStatus(sub);
  const stored = getStoredSubscription(accountId);
  if (stored != null) {
    // Out-of-order delivery: an older event never overwrites a newer one.
    if (event.created < stored.stripeEventCreated) return;
    // An old subscription ending must not revoke a different subscription that is still live.
    if (
      stored.stripeSubscriptionId !== sub.id &&
      !LIVE_STATUSES.has(status) &&
      LIVE_STATUSES.has(stored.status as SubscriptionStatus)
    ) {
      return;
    }
  }
  const priceId = sub.items?.data?.[0]?.price?.id;
  const offer = priceId ? offerIdForPriceId(priceId) : null;
  const endSec = status === "canceling" && sub.cancel_at != null ? sub.cancel_at : periodEndSec(sub);
  upsertStoredSubscription({
    accountId,
    stripeSubscriptionId: sub.id,
    status,
    // Only one subscription product exists: an unknown price is Pro too.
    tier: offer == null || offer === "pro" ? "pro" : null,
    validUntilUnixMs: endSec == null ? null : endSec * 1000,
    stripeEventCreated: event.created,
    updatedAtUnixMs: Date.now(),
  });
}

function applyCheckoutCompleted(session: Stripe.Checkout.Session): void {
  if (session.mode !== "payment" || session.payment_status !== "paid") return;
  const offerId = session.metadata?.offerId;
  if (!isOneTimeOfferId(offerId)) {
    console.warn("[fretflow-server] checkout session", session.id, "has no known one-time offerId:", offerId);
    return;
  }
  const custId = customerId(session.customer);
  const metaAccountId = session.metadata?.accountId;
  const accountId =
    (custId == null ? null : findAccountIdByStripeCustomerId(custId)) ??
    (metaAccountId && getStoredAccount(metaAccountId) != null ? metaAccountId : null);
  if (accountId == null) throw new UnknownAccount(`checkout session ${session.id}`);
  addStoredPurchase({
    stripeCheckoutSessionId: session.id,
    accountId,
    offerId,
    createdAtUnixMs: session.created * 1000,
  });
}

/**
 * Applies a verified Stripe event to the store, at most once per event id. No network.
 * Throws on unexpected failures (nothing recorded) so the webhook can 500 and Stripe retries.
 * An event for an unknown customer is acknowledged without any write, so it can be replayed later.
 */
export function applyStripeEvent(event: Stripe.Event): ApplyStripeEventResult {
  try {
    const applied = applyStripeEventOnce(event.id, event.type, () => {
      switch (event.type) {
        case "customer.subscription.created":
        case "customer.subscription.updated":
        case "customer.subscription.deleted":
          return applySubscription(event, event.data.object);
        case "checkout.session.completed":
        // Delayed payment methods (bank debits) complete unpaid, then send this once the money lands.
        case "checkout.session.async_payment_succeeded":
          return applyCheckoutCompleted(event.data.object);
        default:
          return;
      }
    });
    return applied ? "applied" : "duplicate";
  } catch (error) {
    if (!(error instanceof UnknownAccount)) throw error;
    console.warn("[fretflow-server] stripe event", event.id, event.type, "for unknown account:", error.message);
    return "unknown_account";
  }
}

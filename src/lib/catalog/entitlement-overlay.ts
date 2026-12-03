import type { SubscriptionState } from "../ipc";
import type { CatalogTrackStub } from "./types";

export type CatalogTrackAccess = {
  state: "available" | "premium_locked" | "coming_soon";
  canPractice: boolean;
  isPremiumLocked: boolean;
  isComingSoon: boolean;
};

function hasPlayableChart(track: CatalogTrackStub): boolean {
  if (track.practiceChartKey === "demo") return true;
  if (track.practiceChartKey === "bundled") {
    return Boolean(track.bundledChartFile?.trim());
  }
  return false;
}

/** Pro unlocks every premium track; a bought pack unlocks the tracks that list it in premiumAccessIds. */
export function hasPremiumAccess(
  track: Pick<CatalogTrackStub, "premiumAccessIds">,
  subscription: SubscriptionState | null,
): boolean {
  if (subscription?.entitled) return true;
  const owned = subscription?.ownedOfferIds ?? [];
  return (track.premiumAccessIds ?? []).some((id) => id !== "pro" && owned.includes(id));
}

export function getCatalogTrackAccess(
  track: CatalogTrackStub,
  subscription: SubscriptionState | null,
): CatalogTrackAccess {
  if (track.tier === "premium" && !hasPremiumAccess(track, subscription)) {
    return {
      state: "premium_locked",
      canPractice: false,
      isPremiumLocked: true,
      isComingSoon: false,
    };
  }

  if (track.locked || !hasPlayableChart(track)) {
    return {
      state: "coming_soon",
      canPractice: false,
      isPremiumLocked: false,
      isComingSoon: true,
    };
  }

  return {
    state: "available",
    canPractice: true,
    isPremiumLocked: false,
    isComingSoon: false,
  };
}

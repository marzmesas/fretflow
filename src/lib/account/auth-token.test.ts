import { afterEach, describe, expect, it, vi } from "vitest";
import { requestCheckoutSession } from "./billing-flow";
import { authHeaders, setAuthToken } from "./auth-token";

const input = {
  apiBaseUrl: "http://127.0.0.1:8787",
  offerId: "pro" as const,
  accountId: "acct_1",
  email: "a@example.com",
  accountLabel: "A",
};

function mockFetch() {
  return vi.fn(async (..._args: unknown[]) => ({
    ok: true,
    json: async () => ({
      schemaVersion: 1,
      kind: "checkout",
      status: "ready",
      provider: "stripe",
      summary: "x",
      launchUrl: "https://checkout.stripe.com/pay/cs_test_1",
      offerId: "pro",
      billingMode: "subscription",
    }),
  }));
}

describe("auth token", () => {
  afterEach(() => setAuthToken(null));

  it("sends Authorization on protected calls when a token is set", async () => {
    setAuthToken("sess_abc");
    const f = mockFetch();
    await requestCheckoutSession(input, f as unknown as typeof fetch);
    const init = f.mock.calls[0][1] as unknown as { headers: Record<string, string> };
    expect(init.headers.Authorization).toBe("Bearer sess_abc");
  });

  it("omits Authorization when no token is set", async () => {
    expect(await authHeaders()).toEqual({});
    const f = mockFetch();
    await requestCheckoutSession(input, f as unknown as typeof fetch);
    const init = f.mock.calls[0][1] as unknown as { headers: Record<string, string> };
    expect(init.headers).not.toHaveProperty("Authorization");
  });
});

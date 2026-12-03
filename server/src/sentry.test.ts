import { expect, it } from "vitest";
import { scrubEvent } from "./sentry.js";

it("scrubEvent removes sensitive headers and request bodies", () => {
  const e = scrubEvent({
    type: undefined,
    request: {
      headers: { Authorization: "Bearer x", Cookie: "a=b", "Stripe-Signature": "t=1", "content-type": "application/json" },
      data: { email: "a@b.c", code: "123456" },
      cookies: { a: "b" },
    },
  });
  expect(e.request?.headers).toEqual({ "content-type": "application/json" });
  expect(e.request?.data).toBeUndefined();
  expect(e.request?.cookies).toBeUndefined();
});

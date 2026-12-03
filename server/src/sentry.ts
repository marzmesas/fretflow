/** Sentry setup. Import this first from index.ts. Inert (no SDK init, no network) unless SENTRY_DSN is set. */
import * as Sentry from "@sentry/node";

const SCRUBBED_HEADERS = ["authorization", "cookie", "stripe-signature"];

/** Strips credentials and request bodies (emails, sign-in codes) from an event before it leaves the process. */
export function scrubEvent<T extends Sentry.ErrorEvent>(event: T): T {
  const req = event.request;
  if (req) {
    delete req.data;
    delete req.cookies;
    if (req.headers) {
      for (const k of Object.keys(req.headers)) if (SCRUBBED_HEADERS.includes(k.toLowerCase())) delete req.headers[k];
    }
  }
  return event;
}

export const sentryEnabled = Boolean(process.env.SENTRY_DSN);

if (sentryEnabled) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV,
    release: process.env.SENTRY_RELEASE || undefined,
    // v11 replaced sendDefaultPii with dataCollection (default off for user info, cookies, bodies).
    dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
    beforeSend: scrubEvent,
  });
}

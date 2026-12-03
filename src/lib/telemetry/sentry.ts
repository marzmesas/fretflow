import * as Sentry from "@sentry/browser";

let started = false;

/** Error reporting for the webview. Inert (no SDK init, no network) unless VITE_SENTRY_DSN is set. */
export function initSentry(): void {
  const dsn = import.meta.env.VITE_SENTRY_DSN;
  if (started || typeof dsn !== "string" || dsn === "") return;
  started = true;
  Sentry.init({
    dsn,
    // v11 replaced sendDefaultPii with dataCollection (default off for user info, cookies, bodies).
    dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
    // Errors only: no tracing, no replay.
    integrations: (defaults) => defaults.filter((i) => i.name !== "BrowserSession"),
    beforeSend(event) {
      if (event.request?.headers) delete event.request.headers.Authorization;
      return event;
    },
    beforeBreadcrumb(crumb) {
      if (crumb.category === "fetch" || crumb.category === "xhr") {
        const { request_body_size, response_body_size, ...rest } = crumb.data ?? {};
        crumb.data = rest;
      }
      return crumb;
    },
  });
}

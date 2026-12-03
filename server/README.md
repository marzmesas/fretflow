# Fretflow API (Phase 5 scaffold)

**Optional infra:** the desktop app’s core loop (practice, charts, session) does not require this server. Use it only when exercising subscription sync or webhooks locally.

Minimal service for local development: subscription JSON for the desktop app, optional Stripe webhooks.

```bash
cd server
npm ci
cp .env.example .env
npm run dev
```

- Health: `GET http://127.0.0.1:8787/health`
- Email sign-in (one-time code): `POST /api/v1/auth/start` (emails a 6-digit code), `POST /api/v1/auth/verify` (returns `sessionToken`, 30-day TTL), `POST /api/v1/auth/sign-out` (revokes it). Without `RESEND_API_KEY` + `AUTH_EMAIL_FROM`, `/start` returns 503 unless `AUTH_DEV_LOG_CODES=true` (local dev: the code is printed to the console; ignored under `NODE_ENV=production`). Wrong codes are capped at 5 per code and 10 per email per hour.
- Profile, library-state, progress-state and billing session routes require `Authorization: Bearer <sessionToken>`; the authenticated account overrides any `accountId`/`email` the client sends.
- Catalog seed: `GET /api/v1/catalog`
- Profile seed: `GET /api/v1/profile`
- Profile seed preview: `POST /api/v1/profile/seed-preview`
- Profile write scaffold: `PUT /api/v1/profile`
- Library cloud state: `GET /api/v1/library-state`
- Library cloud state write: `PUT /api/v1/library-state`
- Progress cloud state: `GET /api/v1/progress-state`
- Progress cloud state write: `PUT /api/v1/progress-state`
- Analytics batch intake: `POST /api/v1/analytics/batch`
- Stripe Checkout session scaffold: `POST /api/v1/billing/checkout-session`
- Stripe Billing Portal / recovery scaffold: `POST /api/v1/billing/recovery-session`
- Subscription (desktop `sync_subscription_now`; requires `Authorization: Bearer <sessionToken>`): `GET /api/v1/subscription` — see Billing below
- Stripe: `POST /api/stripe/webhook` (raw body) — see Billing below.

`GET /api/v1/catalog` is intentionally narrow right now:

- metadata only for bundled/free rows plus premium preview rows
- no entitlement filtering
- no imported chart sync
- no practice asset delivery

`POST /api/v1/analytics/batch` is the first analytics delivery path:

- accepts the local `AnalyticsBatchV1` envelope from the desktop app
- validates the batch shape
- logs batch id and accepted event count
- returns an acknowledgement so the client can mark events as sent

`GET /api/v1/profile` is the first non-billing profile scaffold:

- requires `accountId` and `email` query params from the signed-in desktop session
- display name
- onboarding practice goal
- seeded path / first chart recommendation
- daily goal target
- returns the signed-in account's stored profile when present, otherwise an account-seeded default

`POST /api/v1/profile/seed-preview` stops the Account preview from depending on a static mock profile:

- accepts the current local profile seed from the desktop app
- validates the payload shape
- echoes a normalized preview response marked as `frontend_preview`
- keeps this as a non-persistent preview step, not a real profile write

`PUT /api/v1/profile` is the first profile-write scaffold:

- accepts the signed-in account identity plus the first-wave remote profile fields
- accepts the same first-wave remote profile fields
- validates the payload shape
- stores the payload in the signed-in account record (see Storage below)
- returns the normalized saved payload marked as `backend_persisted`

`GET /api/v1/library-state` and `PUT /api/v1/library-state` are the first account-backed library sync scaffold:

- require `accountId` and `email` from the signed-in desktop session
- read and write favorites plus named collections
- keep imported charts, presets, and saved loops on-device for now

`GET /api/v1/progress-state` and `PUT /api/v1/progress-state` are the first account-backed progress sync scaffold:

- require `accountId` and `email` from the signed-in desktop session
- read and write recent session history plus learning-path progress summaries
- keep per-device presets, saved loops, and calibration state local for now

Set `MOCK_SUBSCRIPTION_STATUS=active` (with optional `MOCK_TIER`, `MOCK_VALID_UNTIL_DAYS=14`) to override the stored subscription status in `GET /api/v1/subscription` while previewing the desktop UI. The override applies only when `NODE_ENV` is not `production`; leave `MOCK_SUBSCRIPTION_STATUS` empty to serve the real stored state.
Set `MOCK_PREMIUM_PLAYABLE=true` to let the remote catalog advertise playable premium rows for entitlement testing.
Set the `STRIPE_PRICE_*`, `STRIPE_CHECKOUT_*`, and `STRIPE_BILLING_PORTAL_RETURN_URL` env vars to enable real Stripe Checkout and Billing Portal launches from the desktop Account page.

## Billing

`GET /api/v1/subscription` (bearer token required, 401 `{ "error": "unauthorized" }` otherwise) returns the signed-in account's state from the database:

```json
{ "schemaVersion": 1, "status": "active", "tier": "pro", "validUntilUnixMs": 1767225600000, "ownedOfferIds": ["blues_pack"] }
```

- `status`: `active | trialing | past_due | canceling | canceled | none` (`none` when the account has no subscription). Stripe mapping: `active` + `cancel_at_period_end` → `canceling`; `past_due`/`unpaid` → `past_due`; `canceled`/`incomplete_expired` → `canceled`; `incomplete`/`paused`/other → `none`.
- `tier`: `pro` (the only subscription product), or `null` without a subscription.
- `validUntilUnixMs`: current period end, or the cancellation date (`cancel_at`) while `canceling`.
- `ownedOfferIds`: one-time packs bought (`blues_pack`, `fingerstyle_pack`).

`POST /api/stripe/webhook` applies events only when `STRIPE_WEBHOOK_SECRET` + `STRIPE_SECRET_KEY` are set and the signature verifies (bad signature → 400). Without the secret it logs the event type and returns `{ received: true, verified: false }` without touching the database — never run production without it. Point the Stripe webhook endpoint at these events:

- `customer.subscription.created` / `.updated` / `.deleted` — the account is found by `stripe_customer_id`; `.deleted` stores `canceled`. An event older (`event.created`) than the last one applied for that account is ignored, so out-of-order delivery cannot roll state back; an ending subscription does not overwrite a different subscription that is still live.
- `checkout.session.completed` with `mode=payment` and `payment_status=paid` — records the purchase of `metadata.offerId` (must be a one-time offer). The account is found by the session's customer, falling back to `metadata.accountId`.
- `checkout.session.async_payment_succeeded` — same handling, for delayed payment methods (bank debits) whose `completed` event arrives unpaid. Enable this event on the webhook endpoint in the Stripe dashboard.
- Any other event is recorded and acknowledged.

Idempotency: each event id is recorded in `stripe_events` in the same transaction as its effects, so a redelivered event is applied once. If processing fails the transaction rolls back and the route returns 500, so Stripe retries. An event for a customer with no matching account is logged as a warning and acknowledged (200) without recording it; it can be resent from the Stripe dashboard once the account exists.

The period end is read from `subscription.current_period_end` (the field in the pinned API version `2025-02-24.acacia`), falling back to `items.data[0].current_period_end` for endpoints set to newer API versions.

## Storage

Accounts, sessions, pending sign-in codes, sign-in failure counters, subscriptions, purchases and processed Stripe event ids live in a SQLite database at `server/.data/fretflow.db` (or `$FRETFLOW_DATA_DIR/fretflow.db`), using Node's built-in `node:sqlite` — hence Node >= 22.13. Node prints an `ExperimentalWarning` for it on startup; that is expected.

- The schema is versioned with `PRAGMA user_version`; migrations run automatically when the server starts.
- Upgrading from the old JSON store: on first start, if the database has no accounts and `accounts.json` exists in the data dir, all valid accounts and unexpired sessions are imported in one transaction and the file is renamed to `accounts.json.migrated-<unix ms>`. If the file can't be read or imported, the server refuses to start and leaves the file untouched — fix it or move it aside, then restart.
- Backups: the server writes a consistent snapshot (`VACUUM INTO`) on start and every `FRETFLOW_BACKUP_INTERVAL_HOURS` (default 6; `0` turns it off) to `FRETFLOW_BACKUP_DIR` (default `<data dir>/backups`), keeping the newest `FRETFLOW_BACKUP_KEEP` (default 28, about a week). Before any schema migration it also writes `pre-migration-v<N>-<time>.db`, which is never pruned. Failures are logged and sent to Sentry.
- **Off-host copies are the operator's job:** snapshots on the same disk protect against bad migrations and corruption, not disk loss. Mount the backup dir on separate storage, sync it to object storage (e.g. `rclone`/`aws s3 sync` on a cron), or run Litestream for continuous replication.
- Restore: stop the server, replace `fretflow.db` with a snapshot, delete `fretflow.db-wal` and `fretflow.db-shm`, start.
- One server process per database file.

## Hosting

- `CORS_ORIGINS`: comma-separated browser origins allowed to call the API. Unset = `tauri://localhost`, `http://tauri.localhost`, plus `http://localhost:1420` / `http://127.0.0.1:1420` when `NODE_ENV` is not `production`. Requests without an `Origin` header (Rust backend, Stripe) are always allowed; a disallowed origin gets no CORS headers.
- `TRUST_PROXY`: `1` (hops), `true`, `false`, or any Express trust-proxy value. Default: not trusted. **Set it behind a load balancer**, otherwise every client appears as the proxy's IP and shares one rate limit (and a spoofed `X-Forwarded-For` is only honoured when this is set).
- `NODE_ENV=production`: adds `Strict-Transport-Security`; `MOCK_*` overrides are ignored; `AUTH_DEV_LOG_CODES` is ignored; the Stripe webhook returns 503 without `STRIPE_WEBHOOK_SECRET`; the dev CORS origins are dropped.
- Every response carries `X-Content-Type-Options`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY` and a locked-down CSP; `X-Powered-By` is off.
- Rate limits (per client IP, fixed one-minute window, in-memory, so per process): `POST /api/v1/auth/start` 10, `POST /api/v1/auth/verify` 30, all other `/api/v1/*` 300. Over the limit: 429 `{ "error": "rate_limited", "retryAfterSec": n }` plus `Retry-After`. `/health` and the Stripe webhook are not limited. Running more than one process needs a shared store.
- Errors are JSON: `invalid_json` (400), `payload_too_large` (413), `not_found` (404), `internal_error` (500, details only in server logs), `billing_provider_error` (502, Stripe error logged server-side).
- Error reporting: set `SENTRY_DSN` to send unhandled 5xx errors and failed billing/webhook handlers to Sentry (optional `SENTRY_RELEASE`; environment comes from `NODE_ENV`). Unset = Sentry is not initialised and nothing is sent. Request headers (`Authorization`, `Cookie`, `stripe-signature`) and bodies are stripped before sending.

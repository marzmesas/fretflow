import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";

export type StoredLibraryCollection = {
  id: string;
  name: string;
  trackIds: string[];
  createdAt: string;
};

export type StoredAccountRecord = {
  accountId: string;
  email: string;
  displayName: string | null;
  entitlements: string[];
  lastSignedInAtUnixMs: number;
  stripeCustomerId: string | null;
  remoteProfile: Record<string, unknown> | null;
  libraryRevision: number;
  favoriteTrackIds: string[];
  collections: StoredLibraryCollection[];
  remoteProgress: Record<string, unknown> | null;
};

export type StoredSession = {
  tokenHash: string;
  accountId: string;
  expiresAtUnixMs: number;
};

type StoredAccountSnapshot = {
  schemaVersion: 1;
  accounts: StoredAccountRecord[];
  sessions?: StoredSession[];
};

export type StoredSignInCode = {
  codeHash: Buffer;
  expiresAt: number;
  attempts: number;
  issuedAt: number;
};

export type StoredSignInFailure = { count: number; windowStart: number };

const LEGACY_SCHEMA_VERSION = 1;

// Each entry upgrades the schema by one version (tracked in PRAGMA user_version). Append only.
const MIGRATIONS = [
  `CREATE TABLE accounts (
    account_id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    display_name TEXT,
    entitlements TEXT NOT NULL,
    last_signed_in_at_unix_ms INTEGER NOT NULL,
    stripe_customer_id TEXT,
    remote_profile TEXT,
    library_revision INTEGER NOT NULL DEFAULT 0,
    favorite_track_ids TEXT NOT NULL DEFAULT '[]',
    collections TEXT NOT NULL DEFAULT '[]',
    remote_progress TEXT
  );
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
    expires_at_unix_ms INTEGER NOT NULL
  );
  CREATE INDEX sessions_expires_at ON sessions(expires_at_unix_ms);
  CREATE TABLE sign_in_codes (
    email TEXT PRIMARY KEY,
    code_hash BLOB NOT NULL,
    expires_at_unix_ms INTEGER NOT NULL,
    attempts INTEGER NOT NULL,
    issued_at_unix_ms INTEGER NOT NULL
  );
  CREATE TABLE sign_in_failures (
    email TEXT PRIMARY KEY,
    count INTEGER NOT NULL,
    window_start_unix_ms INTEGER NOT NULL
  );`,
  `CREATE INDEX accounts_stripe_customer_id ON accounts(stripe_customer_id);
  CREATE TABLE subscriptions (
    account_id TEXT PRIMARY KEY REFERENCES accounts(account_id) ON DELETE CASCADE,
    stripe_subscription_id TEXT NOT NULL,
    status TEXT NOT NULL,
    tier TEXT,
    valid_until_unix_ms INTEGER,
    stripe_event_created INTEGER NOT NULL,
    updated_at_unix_ms INTEGER NOT NULL
  );
  CREATE TABLE purchases (
    stripe_checkout_session_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
    offer_id TEXT NOT NULL,
    created_at_unix_ms INTEGER NOT NULL
  );
  CREATE INDEX purchases_account_id ON purchases(account_id);
  CREATE TABLE stripe_events (
    event_id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    processed_at_unix_ms INTEGER NOT NULL
  );`,
];

// ponytail: single process per DB file. Callers' read-modify-write (e.g. library revision checks) is
// safe only because DatabaseSync is synchronous and Node is single-threaded; multiple processes
// sharing the file would need those revision checks inside `BEGIN IMMEDIATE`.
let db: DatabaseSync | null = null;

function dataDir(): string {
  return path.resolve(
    process.env.FRETFLOW_DATA_DIR ||
      path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".data"),
  );
}

function inTransaction<T>(conn: DatabaseSync, fn: () => T): T {
  conn.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    conn.exec("COMMIT");
    return result;
  } catch (error) {
    conn.exec("ROLLBACK");
    throw error;
  }
}

function backupDir(): string {
  return path.resolve(process.env.FRETFLOW_BACKUP_DIR || path.join(dataDir(), "backups"));
}

/** Consistent snapshot of the live DB (safe while serving: VACUUM INTO reads one transaction). */
function snapshotTo(conn: DatabaseSync, file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  conn.prepare("VACUUM INTO ?").run(file);
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");

function migrate(conn: DatabaseSync): void {
  const version = Number((conn.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  if (version >= MIGRATIONS.length) return;
  // Keep a copy of real data before changing its schema (never pruned; migrations are rare).
  if (version > 0) snapshotTo(conn, path.join(backupDir(), `pre-migration-v${version}-${stamp()}.db`));
  inTransaction(conn, () => {
    for (const sql of MIGRATIONS.slice(version)) conn.exec(sql);
    conn.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
  });
}

/** One-time import of the legacy accounts.json. Throws (leaving the file untouched) on any failure. */
function importLegacyJson(conn: DatabaseSync, dir: string): void {
  const file = path.join(dir, "accounts.json");
  if (!fs.existsSync(file)) return;
  const hasAccounts = conn.prepare("SELECT 1 FROM accounts LIMIT 1").get() != null;
  if (hasAccounts) return;
  let parsed: Partial<StoredAccountSnapshot>;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<StoredAccountSnapshot>;
  } catch (error) {
    throw new Error(
      `[fretflow-server] cannot import ${file}: ${error instanceof Error ? error.message : error}. ` +
        "Fix or move the file aside, then restart.",
    );
  }
  if (parsed.schemaVersion !== LEGACY_SCHEMA_VERSION || !Array.isArray(parsed.accounts)) {
    throw new Error(
      `[fretflow-server] cannot import ${file}: unexpected format. Fix or move the file aside, then restart.`,
    );
  }
  // Same as the old Map-backed loader: the last record per accountId wins.
  const accounts = [...new Map(parsed.accounts.filter(isStoredAccountRecord).map((a) => [a.accountId, a])).values()];
  const accountIds = new Set(accounts.map((a) => a.accountId));
  const now = Date.now();
  // Sessions for accounts that were not imported could never resolve, so they are dropped.
  const sessions = (parsed.sessions ?? [])
    .filter(isStoredSession)
    .filter((s) => s.expiresAtUnixMs > now && accountIds.has(s.accountId));
  inTransaction(conn, () => {
    const insertAccount = conn.prepare(
      `INSERT INTO accounts (account_id, email, display_name, entitlements, last_signed_in_at_unix_ms,
         stripe_customer_id, remote_profile, library_revision, favorite_track_ids, collections, remote_progress)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const a of accounts) {
      insertAccount.run(
        a.accountId,
        a.email,
        a.displayName,
        JSON.stringify(a.entitlements),
        a.lastSignedInAtUnixMs,
        a.stripeCustomerId,
        a.remoteProfile == null ? null : JSON.stringify(a.remoteProfile),
        a.libraryRevision ?? 0,
        JSON.stringify(a.favoriteTrackIds ?? []),
        JSON.stringify(a.collections ?? []),
        a.remoteProgress == null ? null : JSON.stringify(a.remoteProgress),
      );
    }
    const insertSession = conn.prepare(
      "INSERT OR REPLACE INTO sessions (token_hash, account_id, expires_at_unix_ms) VALUES (?, ?, ?)",
    );
    for (const s of sessions) insertSession.run(s.tokenHash, s.accountId, s.expiresAtUnixMs);
  });
  fs.renameSync(file, `${file}.migrated-${now}`);
  console.info(
    `[fretflow-server] imported ${accounts.length} accounts and ${sessions.length} sessions from accounts.json ` +
      `(skipped ${parsed.accounts.length - accounts.length} invalid accounts)`,
  );
}

/** Opens (once) the SQLite store, applying migrations and the legacy JSON import. */
export function openAccountStore(): DatabaseSync {
  if (db != null) return db;
  const dir = dataDir();
  fs.mkdirSync(dir, { recursive: true });
  const conn = new DatabaseSync(path.join(dir, "fretflow.db"));
  try {
    conn.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    migrate(conn);
    importLegacyJson(conn, dir);
  } catch (error) {
    conn.close();
    throw error;
  }
  db = conn;
  return db;
}

/**
 * Writes a timestamped snapshot to FRETFLOW_BACKUP_DIR (default <data dir>/backups) and keeps the newest
 * `keep` scheduled snapshots. Returns the new file's path.
 * ponytail: synchronous, blocks requests for the copy's duration; fine at this DB size, move to
 * Litestream or a worker if the DB grows past a few hundred MB.
 */
export function backupDatabase(keep = Number(process.env.FRETFLOW_BACKUP_KEEP) || 28): string {
  const dir = backupDir();
  const file = path.join(dir, `fretflow-${stamp()}.db`);
  snapshotTo(openAccountStore(), file);
  const scheduled = fs
    .readdirSync(dir)
    .filter((f) => /^fretflow-.*\.db$/.test(f))
    .sort();
  for (const old of scheduled.slice(0, Math.max(0, scheduled.length - keep))) fs.rmSync(path.join(dir, old));
  return file;
}

/** Backs up on start and every FRETFLOW_BACKUP_INTERVAL_HOURS (default 6; 0 disables). */
export function startBackupSchedule(onError: (e: unknown) => void): void {
  const hours = Number(process.env.FRETFLOW_BACKUP_INTERVAL_HOURS ?? 6);
  if (!(hours > 0)) return;
  const run = () => {
    try {
      console.info("[fretflow-server] backup written:", backupDatabase());
    } catch (e) {
      onError(e);
    }
  };
  run();
  setInterval(run, hours * 3_600_000).unref();
}

type AccountRow = {
  account_id: string;
  email: string;
  display_name: string | null;
  entitlements: string;
  last_signed_in_at_unix_ms: number;
  stripe_customer_id: string | null;
  remote_profile: string | null;
  library_revision: number;
  favorite_track_ids: string;
  collections: string;
  remote_progress: string | null;
};

function rowToAccount(row: AccountRow): StoredAccountRecord {
  return {
    accountId: row.account_id,
    email: row.email,
    displayName: row.display_name,
    entitlements: JSON.parse(row.entitlements) as string[],
    lastSignedInAtUnixMs: row.last_signed_in_at_unix_ms,
    stripeCustomerId: row.stripe_customer_id,
    remoteProfile: row.remote_profile == null ? null : (JSON.parse(row.remote_profile) as Record<string, unknown>),
    libraryRevision: row.library_revision,
    favoriteTrackIds: JSON.parse(row.favorite_track_ids) as string[],
    collections: JSON.parse(row.collections) as StoredLibraryCollection[],
    remoteProgress: row.remote_progress == null ? null : (JSON.parse(row.remote_progress) as Record<string, unknown>),
  };
}

/** Runs an UPDATE on one account and returns the updated record, or null if the account is unknown. */
function updateAccount(accountId: string, setSql: string, ...values: SQLInputValue[]): StoredAccountRecord | null {
  const { changes } = openAccountStore()
    .prepare(`UPDATE accounts SET ${setSql} WHERE account_id = ?`)
    .run(...values, accountId);
  return Number(changes) === 0 ? null : getStoredAccount(accountId);
}

function normalizeString(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function isStoredLibraryCollection(value: unknown): value is StoredLibraryCollection {
  if (value == null || typeof value !== "object") return false;
  const collection = value as Partial<StoredLibraryCollection>;
  return (
    typeof collection.id === "string" &&
    typeof collection.name === "string" &&
    typeof collection.createdAt === "string" &&
    Array.isArray(collection.trackIds) &&
    collection.trackIds.every((trackId) => typeof trackId === "string")
  );
}

function isStoredSession(value: unknown): value is StoredSession {
  const s = value as Partial<StoredSession> | null;
  return (
    s != null &&
    typeof s.tokenHash === "string" &&
    typeof s.accountId === "string" &&
    typeof s.expiresAtUnixMs === "number"
  );
}

function isStoredAccountRecord(value: unknown): value is StoredAccountRecord {
  if (value == null || typeof value !== "object") return false;
  const record = value as Partial<StoredAccountRecord>;
  return (
    typeof record.accountId === "string" &&
    typeof record.email === "string" &&
    (typeof record.displayName === "string" || record.displayName === null) &&
    Array.isArray(record.entitlements) &&
    record.entitlements.every((entitlement) => typeof entitlement === "string") &&
    typeof record.lastSignedInAtUnixMs === "number" &&
    (typeof record.stripeCustomerId === "string" || record.stripeCustomerId === null) &&
    ((record.remoteProfile != null && typeof record.remoteProfile === "object") ||
      record.remoteProfile === null ||
      record.remoteProfile === undefined) &&
    (record.libraryRevision === undefined || typeof record.libraryRevision === "number") &&
    (record.favoriteTrackIds === undefined ||
      (Array.isArray(record.favoriteTrackIds) &&
        record.favoriteTrackIds.every((trackId) => typeof trackId === "string"))) &&
    (record.collections === undefined ||
      (Array.isArray(record.collections) && record.collections.every(isStoredLibraryCollection))) &&
    ((record.remoteProgress != null && typeof record.remoteProgress === "object") ||
      record.remoteProgress === null ||
      record.remoteProgress === undefined)
  );
}

export function recordSignedInAccount(input: {
  accountId: string;
  email: string;
  displayName: string | null;
  entitlements: string[];
  signedInAtUnixMs: number;
}): StoredAccountRecord {
  openAccountStore()
    .prepare(
      // Signing in without a name (e.g. on a new device) keeps the saved one.
      `INSERT INTO accounts (account_id, email, display_name, entitlements, last_signed_in_at_unix_ms)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET
         email = excluded.email,
         display_name = COALESCE(excluded.display_name, accounts.display_name),
         entitlements = excluded.entitlements,
         last_signed_in_at_unix_ms = excluded.last_signed_in_at_unix_ms`,
    )
    .run(
      input.accountId,
      input.email,
      normalizeString(input.displayName),
      JSON.stringify(input.entitlements),
      input.signedInAtUnixMs,
    );
  return getStoredAccount(input.accountId)!;
}

export function getStoredAccount(accountId: string): StoredAccountRecord | null {
  const row = openAccountStore().prepare("SELECT * FROM accounts WHERE account_id = ?").get(accountId);
  return row == null ? null : rowToAccount(row as AccountRow);
}

export function assignStripeCustomerId(
  accountId: string,
  stripeCustomerId: string,
): StoredAccountRecord | null {
  const normalizedCustomerId = normalizeString(stripeCustomerId);
  if (normalizedCustomerId == null) return null;
  return updateAccount(accountId, "stripe_customer_id = ?", normalizedCustomerId);
}

export function getStoredRemoteProfile(accountId: string): Record<string, unknown> | null {
  return getStoredAccount(accountId)?.remoteProfile ?? null;
}

export function saveStoredRemoteProfile(
  accountId: string,
  remoteProfile: Record<string, unknown>,
): StoredAccountRecord | null {
  return updateAccount(accountId, "remote_profile = ?", JSON.stringify(remoteProfile));
}

export function getStoredFavoriteTrackIds(accountId: string): string[] {
  return getStoredAccount(accountId)?.favoriteTrackIds ?? [];
}

export function getStoredLibraryRevision(accountId: string): number {
  return getStoredAccount(accountId)?.libraryRevision ?? 0;
}

export function saveStoredFavoriteTrackIds(
  accountId: string,
  favoriteTrackIds: string[],
): StoredAccountRecord | null {
  return updateAccount(accountId, "favorite_track_ids = ?", JSON.stringify(favoriteTrackIds));
}

export function getStoredCollections(accountId: string): StoredLibraryCollection[] {
  return getStoredAccount(accountId)?.collections ?? [];
}

export function saveStoredCollections(
  accountId: string,
  collections: StoredLibraryCollection[],
): StoredAccountRecord | null {
  return updateAccount(accountId, "collections = ?", JSON.stringify(collections));
}

export function saveStoredLibraryState(
  accountId: string,
  input: {
    revision: number;
    favoriteTrackIds: string[];
    collections: StoredLibraryCollection[];
  },
): StoredAccountRecord | null {
  return updateAccount(
    accountId,
    "library_revision = ?, favorite_track_ids = ?, collections = ?",
    input.revision,
    JSON.stringify(input.favoriteTrackIds),
    JSON.stringify(input.collections),
  );
}

export function getStoredRemoteProgress(accountId: string): Record<string, unknown> | null {
  return getStoredAccount(accountId)?.remoteProgress ?? null;
}

export function saveStoredRemoteProgress(
  accountId: string,
  remoteProgress: Record<string, unknown>,
): StoredAccountRecord | null {
  return updateAccount(accountId, "remote_progress = ?", JSON.stringify(remoteProgress));
}

export function saveSession(session: StoredSession): void {
  const conn = openAccountStore();
  conn.prepare("DELETE FROM sessions WHERE expires_at_unix_ms <= ?").run(Date.now());
  conn
    .prepare("INSERT OR REPLACE INTO sessions (token_hash, account_id, expires_at_unix_ms) VALUES (?, ?, ?)")
    .run(session.tokenHash, session.accountId, session.expiresAtUnixMs);
}

export function deleteSession(tokenHash: string): void {
  openAccountStore().prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
}

/** Returns the live session, or null if unknown or expired. */
export function findSession(tokenHash: string): StoredSession | null {
  const row = openAccountStore()
    .prepare("SELECT account_id, expires_at_unix_ms FROM sessions WHERE token_hash = ? AND expires_at_unix_ms > ?")
    .get(tokenHash, Date.now()) as { account_id: string; expires_at_unix_ms: number } | undefined;
  return row == null ? null : { tokenHash, accountId: row.account_id, expiresAtUnixMs: row.expires_at_unix_ms };
}

export function getSignInCode(email: string): StoredSignInCode | null {
  const row = openAccountStore()
    .prepare("SELECT code_hash, expires_at_unix_ms, attempts, issued_at_unix_ms FROM sign_in_codes WHERE email = ?")
    .get(email) as
    | { code_hash: Uint8Array; expires_at_unix_ms: number; attempts: number; issued_at_unix_ms: number }
    | undefined;
  return row == null
    ? null
    : {
        codeHash: Buffer.from(row.code_hash),
        expiresAt: row.expires_at_unix_ms,
        attempts: row.attempts,
        issuedAt: row.issued_at_unix_ms,
      };
}

export function putSignInCode(email: string, code: StoredSignInCode): void {
  const conn = openAccountStore();
  conn.prepare("DELETE FROM sign_in_codes WHERE expires_at_unix_ms <= ?").run(Date.now());
  conn
    .prepare(
      `INSERT OR REPLACE INTO sign_in_codes (email, code_hash, expires_at_unix_ms, attempts, issued_at_unix_ms)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(email, code.codeHash, code.expiresAt, code.attempts, code.issuedAt);
}

export function deleteSignInCode(email: string): void {
  openAccountStore().prepare("DELETE FROM sign_in_codes WHERE email = ?").run(email);
}

export function getSignInFailure(email: string): StoredSignInFailure | null {
  const row = openAccountStore()
    .prepare("SELECT count, window_start_unix_ms FROM sign_in_failures WHERE email = ?")
    .get(email) as { count: number; window_start_unix_ms: number } | undefined;
  return row == null ? null : { count: row.count, windowStart: row.window_start_unix_ms };
}

export function recordSignInFailure(email: string, failure: StoredSignInFailure): void {
  openAccountStore()
    .prepare("INSERT OR REPLACE INTO sign_in_failures (email, count, window_start_unix_ms) VALUES (?, ?, ?)")
    .run(email, failure.count, failure.windowStart);
}

export function clearSignInFailure(email: string): void {
  openAccountStore().prepare("DELETE FROM sign_in_failures WHERE email = ?").run(email);
}

export type StoredSubscription = {
  accountId: string;
  stripeSubscriptionId: string;
  status: string;
  tier: string | null;
  validUntilUnixMs: number | null;
  stripeEventCreated: number;
  updatedAtUnixMs: number;
};

export function findAccountIdByStripeCustomerId(stripeCustomerId: string): string | null {
  const row = openAccountStore()
    .prepare("SELECT account_id FROM accounts WHERE stripe_customer_id = ?")
    .get(stripeCustomerId) as { account_id: string } | undefined;
  return row?.account_id ?? null;
}

export function getStoredSubscription(accountId: string): StoredSubscription | null {
  const row = openAccountStore().prepare("SELECT * FROM subscriptions WHERE account_id = ?").get(accountId) as
    | {
        account_id: string;
        stripe_subscription_id: string;
        status: string;
        tier: string | null;
        valid_until_unix_ms: number | null;
        stripe_event_created: number;
        updated_at_unix_ms: number;
      }
    | undefined;
  return row == null
    ? null
    : {
        accountId: row.account_id,
        stripeSubscriptionId: row.stripe_subscription_id,
        status: row.status,
        tier: row.tier,
        validUntilUnixMs: row.valid_until_unix_ms,
        stripeEventCreated: row.stripe_event_created,
        updatedAtUnixMs: row.updated_at_unix_ms,
      };
}

export function upsertStoredSubscription(s: StoredSubscription): void {
  openAccountStore()
    .prepare(
      `INSERT OR REPLACE INTO subscriptions (account_id, stripe_subscription_id, status, tier, valid_until_unix_ms,
         stripe_event_created, updated_at_unix_ms) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(s.accountId, s.stripeSubscriptionId, s.status, s.tier, s.validUntilUnixMs, s.stripeEventCreated, s.updatedAtUnixMs);
}

/** Records a one-time purchase; a repeated checkout session id is ignored. */
export function addStoredPurchase(p: {
  stripeCheckoutSessionId: string;
  accountId: string;
  offerId: string;
  createdAtUnixMs: number;
}): void {
  openAccountStore()
    .prepare(
      `INSERT OR IGNORE INTO purchases (stripe_checkout_session_id, account_id, offer_id, created_at_unix_ms)
       VALUES (?, ?, ?, ?)`,
    )
    .run(p.stripeCheckoutSessionId, p.accountId, p.offerId, p.createdAtUnixMs);
}

export function listOwnedOfferIds(accountId: string): string[] {
  return (
    openAccountStore()
      .prepare("SELECT DISTINCT offer_id FROM purchases WHERE account_id = ? ORDER BY offer_id")
      .all(accountId) as { offer_id: string }[]
  ).map((r) => r.offer_id);
}

/**
 * Runs `apply` at most once per Stripe event id, in one transaction with the event record.
 * Returns false (without calling `apply`) for an already-processed event. If `apply` throws,
 * nothing is recorded, so a redelivery is processed again.
 */
export function applyStripeEventOnce(eventId: string, type: string, apply: () => void): boolean {
  const conn = openAccountStore();
  return inTransaction(conn, () => {
    const { changes } = conn
      .prepare("INSERT OR IGNORE INTO stripe_events (event_id, type, processed_at_unix_ms) VALUES (?, ?, ?)")
      .run(eventId, type, Date.now());
    if (Number(changes) === 0) return false;
    apply();
    return true;
  });
}

import fs from "node:fs";
import path from "node:path";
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

const STORE_SCHEMA_VERSION = 1;
const STORE_FILE = path.resolve(
  process.env.FRETFLOW_DATA_DIR ||
    path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".data"),
  "accounts.json",
);

let accountCache: Map<string, StoredAccountRecord> | null = null;
let sessionCache: Map<string, StoredSession> | null = null;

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

function readSnapshotFile(): Partial<StoredAccountSnapshot> | null {
  if (!fs.existsSync(STORE_FILE)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(STORE_FILE, "utf8")) as Partial<StoredAccountSnapshot>;
    return parsed.schemaVersion === STORE_SCHEMA_VERSION && Array.isArray(parsed.accounts)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function readAccountSnapshot(): Map<string, StoredAccountRecord> {
  const records = (readSnapshotFile()?.accounts ?? []).filter(isStoredAccountRecord);
  return new Map(records.map((record) => [record.accountId, record]));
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

function getSessionCache(): Map<string, StoredSession> {
  sessionCache ??= new Map(
    (readSnapshotFile()?.sessions ?? []).filter(isStoredSession).map((s) => [s.tokenHash, s]),
  );
  return sessionCache;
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

function getAccountCache(): Map<string, StoredAccountRecord> {
  accountCache ??= readAccountSnapshot();
  return accountCache;
}

function persistAccountCache(cache: Map<string, StoredAccountRecord>): void {
  fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true });
  const now = Date.now();
  const sessions = getSessionCache();
  for (const [hash, s] of sessions) if (s.expiresAtUnixMs <= now) sessions.delete(hash);
  const snapshot: StoredAccountSnapshot = {
    schemaVersion: STORE_SCHEMA_VERSION,
    accounts: [...cache.values()],
    sessions: [...sessions.values()],
  };
  fs.writeFileSync(STORE_FILE, JSON.stringify(snapshot, null, 2));
}

export function recordSignedInAccount(input: {
  accountId: string;
  email: string;
  displayName: string | null;
  entitlements: string[];
  signedInAtUnixMs: number;
}): StoredAccountRecord {
  const cache = getAccountCache();
  const existing = cache.get(input.accountId);
  const record: StoredAccountRecord = {
    accountId: input.accountId,
    email: input.email,
    // Signing in without a name (e.g. on a new device) keeps the saved one.
    displayName: normalizeString(input.displayName) ?? existing?.displayName ?? null,
    entitlements: [...input.entitlements],
    lastSignedInAtUnixMs: input.signedInAtUnixMs,
    stripeCustomerId: existing?.stripeCustomerId ?? null,
    remoteProfile: existing?.remoteProfile ?? null,
    libraryRevision: existing?.libraryRevision ?? 0,
    favoriteTrackIds: existing?.favoriteTrackIds ?? [],
    collections: existing?.collections ?? [],
    remoteProgress: existing?.remoteProgress ?? null,
  };
  cache.set(record.accountId, record);
  persistAccountCache(cache);
  return record;
}

export function getStoredAccount(accountId: string): StoredAccountRecord | null {
  return getAccountCache().get(accountId) ?? null;
}

export function assignStripeCustomerId(
  accountId: string,
  stripeCustomerId: string,
): StoredAccountRecord | null {
  const normalizedCustomerId = normalizeString(stripeCustomerId);
  if (normalizedCustomerId == null) return null;
  const cache = getAccountCache();
  const existing = cache.get(accountId);
  if (existing == null) return null;
  const updated: StoredAccountRecord = {
    ...existing,
    stripeCustomerId: normalizedCustomerId,
  };
  cache.set(accountId, updated);
  persistAccountCache(cache);
  return updated;
}

export function getStoredRemoteProfile(accountId: string): Record<string, unknown> | null {
  return getStoredAccount(accountId)?.remoteProfile ?? null;
}

export function saveStoredRemoteProfile(
  accountId: string,
  remoteProfile: Record<string, unknown>,
): StoredAccountRecord | null {
  const cache = getAccountCache();
  const existing = cache.get(accountId);
  if (existing == null) return null;
  const updated: StoredAccountRecord = {
    ...existing,
    remoteProfile: { ...remoteProfile },
  };
  cache.set(accountId, updated);
  persistAccountCache(cache);
  return updated;
}

export function getStoredFavoriteTrackIds(accountId: string): string[] {
  return [...(getStoredAccount(accountId)?.favoriteTrackIds ?? [])];
}

export function getStoredLibraryRevision(accountId: string): number {
  return getStoredAccount(accountId)?.libraryRevision ?? 0;
}

export function saveStoredFavoriteTrackIds(
  accountId: string,
  favoriteTrackIds: string[],
): StoredAccountRecord | null {
  const cache = getAccountCache();
  const existing = cache.get(accountId);
  if (existing == null) return null;
  const updated: StoredAccountRecord = {
    ...existing,
    favoriteTrackIds: [...favoriteTrackIds],
  };
  cache.set(accountId, updated);
  persistAccountCache(cache);
  return updated;
}

export function getStoredCollections(accountId: string): StoredLibraryCollection[] {
  return [...(getStoredAccount(accountId)?.collections ?? [])];
}

export function saveStoredCollections(
  accountId: string,
  collections: StoredLibraryCollection[],
): StoredAccountRecord | null {
  const cache = getAccountCache();
  const existing = cache.get(accountId);
  if (existing == null) return null;
  const updated: StoredAccountRecord = {
    ...existing,
    collections: collections.map((collection) => ({
      ...collection,
      trackIds: [...collection.trackIds],
    })),
  };
  cache.set(accountId, updated);
  persistAccountCache(cache);
  return updated;
}

export function saveStoredLibraryState(
  accountId: string,
  input: {
    revision: number;
    favoriteTrackIds: string[];
    collections: StoredLibraryCollection[];
  },
): StoredAccountRecord | null {
  const cache = getAccountCache();
  const existing = cache.get(accountId);
  if (existing == null) return null;
  const updated: StoredAccountRecord = {
    ...existing,
    libraryRevision: input.revision,
    favoriteTrackIds: [...input.favoriteTrackIds],
    collections: input.collections.map((collection) => ({
      ...collection,
      trackIds: [...collection.trackIds],
    })),
  };
  cache.set(accountId, updated);
  persistAccountCache(cache);
  return updated;
}

export function getStoredRemoteProgress(accountId: string): Record<string, unknown> | null {
  return getStoredAccount(accountId)?.remoteProgress ?? null;
}

export function saveStoredRemoteProgress(
  accountId: string,
  remoteProgress: Record<string, unknown>,
): StoredAccountRecord | null {
  const cache = getAccountCache();
  const existing = cache.get(accountId);
  if (existing == null) return null;
  const updated: StoredAccountRecord = {
    ...existing,
    remoteProgress: { ...remoteProgress },
  };
  cache.set(accountId, updated);
  persistAccountCache(cache);
  return updated;
}

export function saveSession(session: StoredSession): void {
  getSessionCache().set(session.tokenHash, session);
  persistAccountCache(getAccountCache());
}

export function deleteSession(tokenHash: string): void {
  if (getSessionCache().delete(tokenHash)) persistAccountCache(getAccountCache());
}

/** Returns the live session, or null if unknown or expired. */
export function findSession(tokenHash: string): StoredSession | null {
  const s = getSessionCache().get(tokenHash);
  return s != null && s.expiresAtUnixMs > Date.now() ? s : null;
}

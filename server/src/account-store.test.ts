import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const dirs: string[] = [];

/** Fresh module instance backed by a fresh data dir (the DB opens once per module instance). */
async function freshStore(seedJson?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fretflow-store-"));
  dirs.push(dir);
  if (seedJson != null) fs.writeFileSync(path.join(dir, "accounts.json"), seedJson);
  process.env.FRETFLOW_DATA_DIR = dir;
  vi.resetModules();
  return { dir, store: await import("./account-store.js") };
}

afterAll(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe("account store (SQLite)", () => {
  it("round-trips an account with library state, remote progress and stripe id", async () => {
    const { store } = await freshStore();
    store.recordSignedInAccount({
      accountId: "acct_a",
      email: "a@example.com",
      displayName: "Ana",
      entitlements: ["remote:auth"],
      signedInAtUnixMs: 1,
    });
    store.assignStripeCustomerId("acct_a", " cus_123 ");
    store.saveStoredLibraryState("acct_a", {
      revision: 3,
      favoriteTrackIds: ["t1", "t2"],
      collections: [{ id: "c1", name: "Warmups", trackIds: ["t1"], createdAt: "2026-01-01" }],
    });
    store.saveStoredRemoteProgress("acct_a", { sessions: [{ id: "s1" }] });
    store.saveStoredRemoteProfile("acct_a", { goal: "chords" });
    // Signing in again without a name keeps the saved name and the rest of the record.
    store.recordSignedInAccount({
      accountId: "acct_a",
      email: "a@example.com",
      displayName: null,
      entitlements: ["remote:auth", "remote:profile"],
      signedInAtUnixMs: 2,
    });

    expect(store.getStoredAccount("acct_a")).toEqual({
      accountId: "acct_a",
      email: "a@example.com",
      displayName: "Ana",
      entitlements: ["remote:auth", "remote:profile"],
      lastSignedInAtUnixMs: 2,
      stripeCustomerId: "cus_123",
      remoteProfile: { goal: "chords" },
      libraryRevision: 3,
      favoriteTrackIds: ["t1", "t2"],
      collections: [{ id: "c1", name: "Warmups", trackIds: ["t1"], createdAt: "2026-01-01" }],
      remoteProgress: { sessions: [{ id: "s1" }] },
    });
    expect(store.saveStoredRemoteProgress("acct_missing", {})).toBeNull();
    expect(store.getStoredAccount("acct_missing")).toBeNull();
  });

  it("rejects expired sessions and prunes them on the next save", async () => {
    const { store } = await freshStore();
    store.recordSignedInAccount({
      accountId: "acct_s",
      email: "s@example.com",
      displayName: null,
      entitlements: [],
      signedInAtUnixMs: 1,
    });
    const now = Date.now();
    store.saveSession({ tokenHash: "old", accountId: "acct_s", expiresAtUnixMs: now - 1 });
    store.saveSession({ tokenHash: "live", accountId: "acct_s", expiresAtUnixMs: now + 60_000 });
    expect(store.findSession("old")).toBeNull();
    expect(store.findSession("live")?.accountId).toBe("acct_s");
    const remaining = store.openAccountStore().prepare("SELECT token_hash FROM sessions").all();
    expect(remaining).toEqual([{ token_hash: "live" }]);
    store.deleteSession("live");
    expect(store.findSession("live")).toBeNull();
  });

  it("imports accounts.json once, keeping only live sessions, and renames the file", async () => {
    const now = Date.now();
    const legacy = {
      schemaVersion: 1,
      accounts: [
        {
          accountId: "acct_one",
          email: "one@example.com",
          displayName: "One",
          entitlements: ["remote:auth"],
          lastSignedInAtUnixMs: 100,
          stripeCustomerId: "cus_one",
          remoteProfile: { goal: "scales" },
          libraryRevision: 4,
          favoriteTrackIds: ["t9"],
          collections: [{ id: "c", name: "Mine", trackIds: ["t9"], createdAt: "2026-02-02" }],
          remoteProgress: { streak: 2 },
        },
        // Older record shape without the library/progress fields.
        {
          accountId: "acct_two",
          email: "two@example.com",
          displayName: null,
          entitlements: [],
          lastSignedInAtUnixMs: 200,
          stripeCustomerId: null,
        },
        { accountId: "acct_bad", email: 42 },
      ],
      sessions: [
        { tokenHash: "expired", accountId: "acct_one", expiresAtUnixMs: now - 1000 },
        { tokenHash: "live", accountId: "acct_two", expiresAtUnixMs: now + 86_400_000 },
      ],
    };
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { dir, store } = await freshStore(JSON.stringify(legacy));

    expect(store.getStoredAccount("acct_one")).toEqual(legacy.accounts[0]);
    expect(store.getStoredAccount("acct_two")).toMatchObject({
      email: "two@example.com",
      remoteProfile: null,
      libraryRevision: 0,
      favoriteTrackIds: [],
      collections: [],
      remoteProgress: null,
    });
    expect(store.getStoredAccount("acct_bad")).toBeNull();
    expect(store.findSession("live")?.accountId).toBe("acct_two");
    expect(store.openAccountStore().prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 1 });

    const files = fs.readdirSync(dir);
    expect(files).not.toContain("accounts.json");
    expect(files.some((f) => /^accounts\.json\.migrated-\d+$/.test(f))).toBe(true);
    expect(info.mock.calls.flat().join(" ")).toMatch(/imported 2 accounts and 1 sessions/);
    info.mockRestore();
  });

  it.each([
    ["corrupt JSON", "{ not json"],
    ["unexpected format", JSON.stringify({ schemaVersion: 99, accounts: [] })],
    [
      "a failing insert (duplicate email)",
      JSON.stringify({
        schemaVersion: 1,
        accounts: ["acct_x", "acct_y"].map((accountId) => ({
          accountId,
          email: "dup@example.com",
          displayName: null,
          entitlements: [],
          lastSignedInAtUnixMs: 1,
          stripeCustomerId: null,
        })),
      }),
    ],
  ])("refuses to start on %s and leaves the file untouched", async (_label, contents) => {
    const { dir, store } = await freshStore(contents);
    expect(() => store.openAccountStore()).toThrow();
    // Retrying (as a restart would) fails the same way: nothing was half-imported.
    expect(() => store.openAccountStore()).toThrow();
    expect(fs.readFileSync(path.join(dir, "accounts.json"), "utf8")).toBe(contents);
    expect(fs.readdirSync(dir).some((f) => f.includes("migrated"))).toBe(false);
  });

  it("backs up to readable snapshots and keeps only the newest N", async () => {
    const { dir, store } = await freshStore();
    store.recordSignedInAccount({
      accountId: "acct_b",
      email: "b@example.com",
      displayName: null,
      entitlements: [],
      signedInAtUnixMs: 1,
    });
    let last = "";
    for (let i = 0; i < 3; i++) {
      last = store.backupDatabase(2);
      await new Promise((r) => setTimeout(r, 5)); // distinct ms timestamps
    }
    expect(fs.readdirSync(path.join(dir, "backups")).filter((f) => f.startsWith("fretflow-"))).toHaveLength(2);
    const { DatabaseSync } = await import("node:sqlite");
    const copy = new DatabaseSync(last, { readOnly: true });
    expect(copy.prepare("SELECT email FROM accounts").all()).toEqual([{ email: "b@example.com" }]);
    copy.close();
  });

  it("snapshots an existing DB before migrating its schema", async () => {
    const { dir } = await freshStore();
    const { DatabaseSync } = await import("node:sqlite");
    const old = new DatabaseSync(path.join(dir, "fretflow.db"));
    old.exec("CREATE TABLE accounts (account_id TEXT PRIMARY KEY); PRAGMA user_version = 1;");
    old.close();
    vi.resetModules();
    const store = await import("./account-store.js");
    expect(() => store.openAccountStore()).toThrow(); // migration 2 needs the full v1 schema
    expect(fs.readdirSync(path.join(dir, "backups")).some((f) => f.startsWith("pre-migration-v1-"))).toBe(true);
  });
});

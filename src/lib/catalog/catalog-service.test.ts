import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getCatalogMigrationTarget,
  getCatalogSnapshot,
  invalidateCatalogSnapshot,
  loadCatalogSnapshot,
} from "./catalog-service";

const REMOTE = { sourceMode: "remote_api", apiBaseUrl: "http://127.0.0.1:8787" } as const;
const okPayload = {
  schemaVersion: 1,
  tracks: [
    {
      id: "remote-track",
      title: "Remote Track",
      artist: "Fretflow",
      tier: "free",
      practiceChartKey: "bundled",
      bundledChartFile: "remote-track.json",
    },
  ],
};
const jsonFetch = (ok: boolean, body: unknown, status = 200) =>
  vi.fn(async () => ({ ok, status, json: async () => body })) as unknown as typeof fetch;

describe("catalog-service", () => {
  afterEach(() => vi.restoreAllMocks());

  it("returns a sync snapshot with catalog metadata", () => {
    invalidateCatalogSnapshot();
    const snapshot = getCatalogSnapshot();
    expect(snapshot.sourceMode).toBe("local_seed");
    expect(snapshot.migrationTarget.key).toBe("bundled_metadata_seed");
    expect(snapshot.tracks.length).toBeGreaterThan(0);
    expect(snapshot.skillTags.length).toBeGreaterThan(0);
    expect(snapshot.techniqueTags.length).toBeGreaterThan(0);
    expect(snapshot.playableBundledTracks.every((track) => track.tier === "free")).toBe(true);
  });

  it("exposes the same shape through the async loader", async () => {
    invalidateCatalogSnapshot();
    const snapshot = await loadCatalogSnapshot();
    expect(snapshot.tracks.length).toBe(getCatalogSnapshot().tracks.length);
    expect(snapshot.skillTags).toEqual(getCatalogSnapshot().skillTags);
  });

  it("exposes the remote migration target directly", () => {
    expect(getCatalogMigrationTarget().includesEntitlements).toBe(false);
    expect(getCatalogMigrationTarget().includesPremiumPreviewRows).toBe(true);
  });

  it("reuses the cached snapshot until invalidated", async () => {
    invalidateCatalogSnapshot();
    const first = await loadCatalogSnapshot();
    const second = getCatalogSnapshot();
    expect(second).toBe(first);

    invalidateCatalogSnapshot();
    const refreshed = getCatalogSnapshot();
    expect(refreshed).not.toBe(first);
    expect(refreshed.tracks).toEqual(first.tracks);
  });

  it("supports force-refresh through the async loader", async () => {
    invalidateCatalogSnapshot();
    const first = await loadCatalogSnapshot();
    const refreshed = await loadCatalogSnapshot({ forceRefresh: true });
    expect(refreshed).not.toBe(first);
    expect(refreshed.skillTags).toEqual(first.skillTags);
  });

  it("loads the remote catalog behind an explicit flag", async () => {
    invalidateCatalogSnapshot();
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        schemaVersion: 1,
        generatedAt: new Date(0).toISOString(),
        migrationTarget: {
          schemaVersion: 1,
          key: "bundled_metadata_seed",
          label: "Bundled metadata seed with premium unlock previews",
          includesPremiumPreviewRows: true,
          includesPlayablePremiumTracks: true,
          includesEntitlements: true,
          includesImportedCharts: false,
          includesPracticeAssets: false,
        },
        tracks: [
          {
            id: "remote-track",
            title: "Remote Track",
            artist: "Fretflow",
            tier: "free",
            practiceChartKey: "bundled",
            bundledChartFile: "remote-track.json",
          },
          {
            id: "remote-premium-track",
            title: "Remote Premium Track",
            artist: "Fretflow",
            tier: "premium",
            practiceChartKey: "bundled",
            bundledChartFile: "remote-premium-track.json",
            premiumAccessIds: ["pro"],
          },
        ],
      }),
    })) as unknown as typeof fetch;

    const snapshot = await loadCatalogSnapshot({
      sourceMode: "remote_api",
      apiBaseUrl: "http://127.0.0.1:8787",
      fetchImpl,
    });

    expect(snapshot.sourceMode).toBe("remote_api");
    expect(snapshot.tracks[0]?.id).toBe("remote-track");
    expect(snapshot.migrationTarget.includesPlayablePremiumTracks).toBe(true);
    expect(snapshot.tracks[1]?.premiumAccessIds).toEqual(["pro"]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("promotes the last loaded snapshot into the default shared view", async () => {
    invalidateCatalogSnapshot();
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        schemaVersion: 1,
        generatedAt: new Date(0).toISOString(),
        migrationTarget: {
          schemaVersion: 1,
          key: "bundled_metadata_seed",
          label: "Remote seed",
          includesPremiumPreviewRows: true,
          includesPlayablePremiumTracks: true,
          includesEntitlements: true,
          includesImportedCharts: false,
          includesPracticeAssets: false,
        },
        tracks: [
          {
            id: "remote-track",
            title: "Remote Track",
            artist: "Fretflow",
            tier: "free",
            practiceChartKey: "bundled",
            bundledChartFile: "remote-track.json",
          },
        ],
      }),
    })) as unknown as typeof fetch;

    const snapshot = await loadCatalogSnapshot({
      sourceMode: "remote_api",
      apiBaseUrl: "http://127.0.0.1:8787",
      fetchImpl,
      forceRefresh: true,
    });

    expect(getCatalogSnapshot().sourceMode).toBe("remote_api");
    expect(getCatalogSnapshot().tracks[0]?.id).toBe(snapshot.tracks[0]?.id);
  });

  it("falls back to the built-in catalog when the remote fetch rejects, then retries", async () => {
    invalidateCatalogSnapshot();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchImpl = vi.fn(async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    const first = await loadCatalogSnapshot({ ...REMOTE, fetchImpl });
    expect(first.sourceMode).toBe("local_seed");
    expect(first.tracks.length).toBeGreaterThan(0);
    expect(warn).toHaveBeenCalledTimes(1);
    await loadCatalogSnapshot({ ...REMOTE, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("falls back on a non-ok response", async () => {
    invalidateCatalogSnapshot();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const snapshot = await loadCatalogSnapshot({ ...REMOTE, fetchImpl: jsonFetch(false, {}, 503) });
    expect(snapshot.sourceMode).toBe("local_seed");
    expect(snapshot.tracks.length).toBeGreaterThan(0);
  });

  it("falls back when the payload has no valid tracks", async () => {
    invalidateCatalogSnapshot();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const snapshot = await loadCatalogSnapshot({
      ...REMOTE,
      fetchImpl: jsonFetch(true, { schemaVersion: 1, tracks: [{ nope: true }] }),
    });
    expect(snapshot.sourceMode).toBe("local_seed");
    expect(snapshot.tracks.length).toBeGreaterThan(0);
  });

  it("caches a successful remote snapshot and passes an abort signal", async () => {
    invalidateCatalogSnapshot();
    const fetchImpl = jsonFetch(true, okPayload);
    const first = await loadCatalogSnapshot({ ...REMOTE, fetchImpl });
    const second = await loadCatalogSnapshot({ ...REMOTE, fetchImpl });
    expect(first.sourceMode).toBe("remote_api");
    expect(second).toBe(first);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const init = vi.mocked(fetchImpl).mock.calls[0]?.[1];
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });
});

import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "$lib/tauri-env";

let token: string | null = null;
// First load of the token from Tauri; protected calls wait on it so an early page fetch can't go out unauthenticated.
let initialLoad: Promise<void> | null = null;

export function setAuthToken(next: string | null): void {
  token = next && next.trim() !== "" ? next : null;
}

export function getAuthToken(): string | null {
  return token;
}

/** Bearer header for protected API routes; empty when signed out. */
export async function authHeaders(): Promise<Record<string, string>> {
  await (initialLoad ??= refreshAuthToken());
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Re-reads the session token held by the Tauri backend. */
export async function refreshAuthToken(): Promise<void> {
  if (!isTauri()) return;
  try {
    setAuthToken(await invoke<string | null>("get_auth_token"));
  } catch {
    setAuthToken(null);
  }
}

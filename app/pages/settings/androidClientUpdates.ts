import { effect, lifecycle, platform, signal, untracked } from "nsh";
import { AndroidUpdater } from "ochi/core";
import { transport } from "../../lib/state";
import type { AndroidReleaseDto } from "./api";

export type AndroidUpdateError = "check" | "download" | "integrity" | "package" | "permission" | "install";
type Installed = { versionName: string; versionCode: number };
export type AndroidUpdateStatus = {
  phase: "idle" | "downloading" | "verifying" | "cancelling" | "permission" | "ready" | "external";
  received: number;
  total: number;
  staged: boolean;
  error: Exclude<AndroidUpdateError, "check"> | "retired" | null;
};

type Catalog = {
  origin: string;
  installed: Installed | null;
  release: AndroidReleaseDto | null;
  checked: boolean;
  checking: boolean;
  error: AndroidUpdateError | null;
};

const catalog = signal<Catalog>({ origin: "", installed: null, release: null, checked: false, checking: false, error: null });
const nativeStatus = signal<AndroidUpdateStatus>({ phase: "idle", received: 0, total: 0, staged: false, error: null });
const dismissed = signal(new Set<string>());
const nextCheck = new Map<string, number>();
const CHECK_INTERVAL = 6 * 60 * 60 * 1000;
const FAILURE_INTERVAL = 15 * 60 * 1000;
let request: AbortController | null = null;

export const androidUpdateCatalog = () => catalog();
export const androidUpdateStatus = () => nativeStatus();

export function androidUpdateInProgress(status: AndroidUpdateStatus): boolean {
  return status.phase === "downloading" || status.phase === "verifying" || status.phase === "cancelling" || status.phase === "external";
}

export function availableAndroidUpdate(): AndroidReleaseDto | null {
  const { release, installed, origin } = catalog();
  return origin === transport.effectiveOrigin && release && installed && release.version_code > installed.versionCode ? release : null;
}

function noticeKey(origin: string, release: AndroidReleaseDto): string {
  return `${origin}\0${release.sha256.toLowerCase()}`;
}

export function androidUpdateNotice(): AndroidReleaseDto | null {
  if (platform.os !== "android") return null;
  const release = availableAndroidUpdate();
  return release && !dismissed().has(noticeKey(catalog().origin, release)) ? release : null;
}

export function dismissAndroidUpdateNotice(): void {
  const release = availableAndroidUpdate();
  if (release) dismissed.set(new Set([...dismissed(), noticeKey(catalog().origin, release)]));
}

function patch(values: Partial<Catalog>): void {
  catalog.set({ ...catalog(), ...values });
}

function selectOrigin(origin: string): void {
  if (origin === catalog().origin) return;
  request?.abort();
  request = null;
  AndroidUpdater.configure(origin);
  catalog.set({ origin, installed: null, release: null, checked: false, checking: false, error: null });
  syncAndroidUpdateStatus();
}

export function syncAndroidUpdateStatus(): void {
  const status = JSON.parse(AndroidUpdater.status()) as AndroidUpdateStatus;
  const previous = nativeStatus();
  if (status.phase !== previous.phase || status.received !== previous.received || status.total !== previous.total ||
      status.staged !== previous.staged || status.error !== previous.error) nativeStatus.set(status);
  if (status.error === "retired") {
    const origin = catalog().origin;
    AndroidUpdater.select(origin, null);
    patch({ release: null, checked: false, error: "download" });
    void checkAndroidClientUpdates(true, "download");
  }
}

function refreshInstalledVersion(): Installed | null {
  const installed = JSON.parse(AndroidUpdater.installed()) as Installed | null;
  if (installed) patch({ installed });
  syncAndroidUpdateStatus();
  return installed;
}

export async function checkAndroidClientUpdates(manual = false, retainedError: AndroidUpdateError | null = null): Promise<void> {
  if (platform.os !== "android") return;
  const origin = transport.effectiveOrigin;
  selectOrigin(origin);
  const status = nativeStatus();
  if (!origin || request || (androidUpdateInProgress(status) && status.phase !== "cancelling")) return;
  if (!manual && Date.now() < (nextCheck.get(origin) ?? 0)) return;
  const controller = new AbortController();
  request = controller;
  nextCheck.set(origin, Date.now() + FAILURE_INTERVAL);
  patch({ checking: true, error: retainedError });
  const timeout = setTimeout(() => controller.abort(), 15000);
  const current = () => request === controller && transport.effectiveOrigin === origin;
  try {
    const installed = refreshInstalledVersion();
    if (!installed) throw new Error("installed version unavailable");
    const response = await fetch(`${origin}/api/v1/client-releases`, {
      credentials: "omit", redirect: "error", signal: controller.signal, headers: { Accept: "application/json" },
    });
    if (!response.ok) throw new Error("release catalog unavailable");
    const { android } = await response.json() as { android: AndroidReleaseDto | null };
    if (!current()) return;
    if (android !== null && (!android || typeof android.release_notes !== "string" ||
        android.release_notes.length > 20000 || !Number.isFinite(Date.parse(android.published_at)))) {
      throw new Error("invalid release metadata");
    }
    if (!AndroidUpdater.select(origin, android === null ? null : JSON.stringify(android))) {
      patch({ release: null, checked: false });
      throw new Error("invalid Android release");
    }
    if (android && android.version_code <= installed.versionCode) AndroidUpdater.select(origin, null);
    patch({ release: android, checked: true });
    nextCheck.set(origin, Date.now() + CHECK_INTERVAL);
  } catch {
    if (current()) patch({ error: retainedError ?? "check" });
  } finally {
    clearTimeout(timeout);
    if (request === controller) {
      request = null;
      patch({ checking: false });
      syncAndroidUpdateStatus();
    }
  }
}

/** Observes the configured backend and Android foreground after app hydration. */
export function observeAndroidClientUpdates(enabled: () => boolean = () => true): void {
  if (platform.os !== "android") return;
  effect(() => {
    if (!enabled()) return;
    const active = lifecycle() === "active";
    const origin = transport.effectiveOrigin;
    untracked(() => {
      selectOrigin(origin);
      if (active && origin) {
        refreshInstalledVersion();
        void checkAndroidClientUpdates();
      }
    });
  });
}

export function downloadAndroidUpdate(): void {
  if (!availableAndroidUpdate() || catalog().checking) return;
  patch({ error: null });
  AndroidUpdater.download();
  syncAndroidUpdateStatus();
}

export function cancelAndroidUpdate(): void {
  AndroidUpdater.cancel();
  syncAndroidUpdateStatus();
}

export function clearAndroidUpdate(): void {
  AndroidUpdater.clearDownload();
  patch({ error: null });
  syncAndroidUpdateStatus();
}

export async function installAndroidUpdate(): Promise<void> {
  if (!availableAndroidUpdate() || catalog().checking) return;
  patch({ error: null });
  await AndroidUpdater.install();
  refreshInstalledVersion();
}

export async function openAndroidInstallPermission(): Promise<void> {
  if (catalog().checking) return;
  await AndroidUpdater.openPermissionSettings();
  refreshInstalledVersion();
}

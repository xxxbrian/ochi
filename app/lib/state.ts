import { Storage, computed, effect, locale as systemLocale, platform, signal } from "nsh";
import { setLocale as setI18nLocale, t } from "nsh/i18n";
import { Speech } from "nsh-extra";
import { AudioRecorder, OchiInfo, PreferencesEngine, SecureAuth } from "ochi/core";
import {
  applyAppearance,
  applyLook,
  LOOK_METRICS,
  type AppearanceMode,
  type DensityMode,
  type LookStyle,
} from "../theme/looks";
import { logFailure } from "./log";
import { OchiApiError, OchiTransport } from "./transport";
import { isNativeMobile } from "./displayPreferences";

// ── Types mirroring crates/ochi-protocol & crates/ochi-client-core ───────────

export interface UserSummary {
  id: string;
  username: string;
  display_name?: string;
  role: "admin" | "user";
}

export interface UserPreferencesDto {
  memory_enabled: boolean;
  computer_default: boolean;
  preferred_model_id: string | null;
  language: "system" | "en" | "zh-CN" | "zh-TW";
  dictation_mode: "auto" | "system" | "server";
}

export interface ClientUiPreferencesDto {
  appearance: AppearanceMode;
  look: LookStyle;
  font_scale_pct: number;
  density: DensityMode;
  reduced_motion: boolean;
  preferred_effort: string | null;
}

export interface PreferencesViewModelDto {
  loading: boolean;
  error?: string;
  ui: ClientUiPreferencesDto;
  account?: UserPreferencesDto;
  resolved_locale: string;
}

export interface MePayload {
  user: UserSummary;
  preferences: UserPreferencesDto;
  main_assistant_id: string;
  bot_process_visible: boolean;
}

export interface SpeechCapabilitiesState {
  serverDictationEnabled: boolean;
  serverReadAloudEnabled: boolean;
  systemDictationAvailable: boolean;
  microphoneRecordingAvailable: boolean;
  resolvedDictationSource: "system" | "server" | "unavailable";
}

// ── Persistent Storage Keys (non-secret UI & origin settings only) ───────────

const STORAGE_ORIGIN_KEY = "ochi.serverOrigin";
const STORAGE_UI_PREFS_KEY = "ochi.uiPrefs";
const STORAGE_LOGIN_LANGUAGE_KEY = "ochi.loginLanguage";

function defaultOrigin(): string {
  if (platform.os === "web") {
    // On web, empty origin resolves relative `/api/v1/*` against the hosting origin.
    return "";
  }
  return "http://localhost:8080";
}

// ── Singleton Reactive Store ─────────────────────────────────────────────────

const initialSystemLang = systemLocale() || "en";
const prefsEngine = new PreferencesEngine(null, initialSystemLang);

function readPrefsSnapshot(): PreferencesViewModelDto {
  return JSON.parse(prefsEngine.viewModel()) as PreferencesViewModelDto;
}

const serverOriginSig = signal<string>(defaultOrigin());
const sessionUserSig = signal<UserSummary | null>(null);
const mainAssistantIdSig = signal<string | null>(null);
const botProcessVisibleSig = signal<boolean>(false);
const authLoadingSig = signal<boolean>(false);
const realtimeConnectedSig = signal<boolean>(false);
const prefsSig = signal<PreferencesViewModelDto>(readPrefsSnapshot(), { equals: false });
const preLoginLocaleSig = signal<"en" | "zh-CN" | "zh-TW" | null>(null);

// Every preference write publishes a new snapshot. These memos notify only when
// their value changes, so an unrelated write leaves theme, language and requests alone.
export const activeLook = computed(() => prefsSig().ui.look);
export const activeAppearance = computed(() => prefsSig().ui.appearance);
export const activeLocale = computed((): string => {
  const resolved = prefsSig().resolved_locale || "en";
  return sessionUserSig() ? resolved : preLoginLocaleSig() ?? resolved;
});

const serverDictationEnabledSig = signal<boolean>(false);
const serverReadAloudEnabledSig = signal<boolean>(false);
const systemDictationAvailableSig = signal<boolean>(false);
const microphoneAvailableSig = signal<boolean>(false);

/** Shared transport client bound to reactive server origin and resolved locale. */
export const transport = new OchiTransport({
  getOrigin: () => serverOriginSig(),
  // Requests made inside an effect subscribe to this, so it must stay a memo.
  getLocale: activeLocale,
  getSession: () => sessionGeneration,
  onUnauthorized: () => {
    clearSession();
    void transport.disconnectRealtime();
  },
});

transport.onConnectionChange((connected) => {
  realtimeConnectedSig.set(connected);
});

// Keep NSH live theme, appearance, and i18n locale synchronized with PreferencesEngine.
effect(() => {
  applyLook(activeLook());
});
effect(() => {
  applyAppearance(activeAppearance());
});
effect(() => {
  const locale = activeLocale();
  setI18nLocale(locale);
  void transport.sendLocaleUpdate(locale);
});

// ── Public Read-Only Reactive Accessors ──────────────────────────────────────

export const serverOrigin = () => serverOriginSig();
export const sessionUser = () => sessionUserSig();
export const isAuthenticated = () => sessionUserSig() !== null;
export const authLoading = () => authLoadingSig();
export const mainAssistantId = () => mainAssistantIdSig();
export const botProcessVisible = () => botProcessVisibleSig();
export const realtimeConnected = () => realtimeConnectedSig();
export const preferences = () => prefsSig();
export const preLoginLanguage = () => preLoginLocaleSig();
export const lookMetrics = computed(() => LOOK_METRICS[activeLook()]);

export const speechCapabilities = computed<SpeechCapabilitiesState>(() => {
  const mode = prefsSig().account?.dictation_mode ?? "auto";
  const serverDictationEnabled = serverDictationEnabledSig();
  const systemDictationAvailable = systemDictationAvailableSig();
  const microphoneRecordingAvailable = microphoneAvailableSig();
  const resolved = OchiInfo.resolveDictationSource(
    platform.os === "web" ? "server" : mode,
    serverDictationEnabled,
    serverDictationEnabled && systemDictationAvailable,
    microphoneRecordingAvailable,
  ) as "system" | "server" | "unavailable";

  return {
    serverDictationEnabled,
    serverReadAloudEnabled: serverReadAloudEnabledSig(),
    systemDictationAvailable,
    microphoneRecordingAvailable,
    resolvedDictationSource: resolved,
  };
});

// ── Store Actions ────────────────────────────────────────────────────────────

/** Hydrates persisted non-secret origin and UI preferences from async `Storage`. */
export async function hydrateStoredPreferences(): Promise<void> {
  try {
    const [storedOrigin, storedUiRaw, storedLanguage] = await Promise.all([
      Storage.getItem(STORAGE_ORIGIN_KEY),
      Storage.getItem(STORAGE_UI_PREFS_KEY),
      Storage.getItem(STORAGE_LOGIN_LANGUAGE_KEY),
    ]);
    if (storedOrigin && storedOrigin.trim().length > 0) {
      serverOriginSig.set(storedOrigin.trim().replace(/\/+$/, ""));
    }
    if (storedLanguage === "en" || storedLanguage === "zh-CN" || storedLanguage === "zh-TW") {
      preLoginLocaleSig.set(storedLanguage);
    }
    const parsed = storedUiRaw ? JSON.parse(storedUiRaw) as Partial<ClientUiPreferencesDto> : {};
    const ui = isNativeMobile ? parsed : { appearance: "light", ...parsed };
    prefsEngine.updateUi(JSON.stringify(ui));
    prefsSig.set(readPrefsSnapshot());
  } catch (reason) {
    // Unreadable persisted preferences leave the defaults active.
    logFailure("Restoring preferences")(reason);
  }
}

export function setServerOrigin(nextOrigin: string): void {
  const normalized = nextOrigin.trim().replace(/\/+$/, "");
  const changed = normalized !== serverOriginSig();
  if (changed) {
    const hadSession = sessionUserSig() !== null;
    clearSession();
    serverOriginSig.set(normalized);
    if (hadSession) void transport.disconnectRealtime();
  }
  void Storage.setItem(STORAGE_ORIGIN_KEY, normalized).catch(logFailure("Saving the server address"));
}

/** Sets a local language override before sign-in so the login screen switches immediately. */
export function setPreLoginLocale(locale: "en" | "zh-CN" | "zh-TW" | null): void {
  preLoginLocaleSig.set(locale);
  void Storage.setItem(STORAGE_LOGIN_LANGUAGE_KEY, locale ?? "system").catch(logFailure("Saving the login language"));
}

/** Updates local UI preferences (look, appearance, density, font scale, reduced motion, effort). */
export function updateUiPreferences(patch: Partial<ClientUiPreferencesDto>): void {
  prefsEngine.updateUi(JSON.stringify(patch));
  const next = readPrefsSnapshot();
  prefsSig.set(next);
  void Storage.setItem(STORAGE_UI_PREFS_KEY, JSON.stringify(next.ui)).catch(logFailure("Saving UI preferences"));
}

interface PendingWriteDto {
  write_id: number;
  epoch: number;
  patch: Partial<UserPreferencesDto>;
}

interface PreferenceAccount {
  id: string;
  origin: string;
  controller: AbortController;
  // The engine dispatches in enqueue order, with one PATCH in flight per account.
  writes: Array<(saved: boolean) => void>;
  reload?: Promise<boolean>;
  request: OchiTransport;
}

let preferenceAccount: PreferenceAccount | null = null;
let sessionGeneration = 0;

function setPreferenceAccount(id: string | null) {
  const origin = serverOriginSig();
  if (id && preferenceAccount?.id === id && preferenceAccount.origin === origin) return;
  const previous = preferenceAccount;
  preferenceAccount = null;
  previous?.controller.abort();
  for (const resolve of previous?.writes ?? []) resolve(false);
  // Force an epoch change even if two installations use the same account ID.
  prefsEngine.setAccount(null);
  if (id) {
    const request = new OchiTransport({
      getOrigin: () => origin,
      getLocale: activeLocale,
      getSession: () => sessionGeneration,
      onUnauthorized: () => {
        if (preferenceAccount?.request !== request) return;
        clearSession();
        void transport.disconnectRealtime();
      },
    });
    preferenceAccount = { id, origin, request, controller: new AbortController(), writes: [] };
    prefsEngine.setAccount(id);
  }
}

function clearSession() {
  sessionGeneration += 1;
  setPreferenceAccount(null);
  sessionUserSig.set(null);
  mainAssistantIdSig.set(null);
  botProcessVisibleSig.set(false);
  prefsSig.set(readPrefsSnapshot());
}

/** What the user is told: the server's own message, else `fallback` (decode and network errors are only logged). */
function preferenceFailure(reason: unknown, fallback: string): string {
  if (reason instanceof OchiApiError) return reason.message;
  logFailure("Syncing preferences")(reason);
  return fallback;
}

async function dispatchPreferenceWrite(account: PreferenceAccount, rawWrite: string): Promise<void> {
  if (account.reload) await account.reload;
  if (preferenceAccount !== account) return;
  const write = JSON.parse(rawWrite) as PendingWriteDto;
  let saved = false;
  let next: string | null;
  try {
    const { text } = await account.request.requestRaw("PATCH", "/api/v1/preferences", {
      body: write.patch,
      signal: account.controller.signal,
    });
    if (preferenceAccount !== account) return;
    next = prefsEngine.confirmWrite(write.epoch, write.write_id, text);
    saved = true;
  } catch (reason) {
    if (preferenceAccount !== account) return;
    next = prefsEngine.failWrite(write.epoch, write.write_id, preferenceFailure(reason, t("error.save")));
  }
  account.writes.shift()?.(saved);
  prefsSig.set(readPrefsSnapshot());
  if (next) void dispatchPreferenceWrite(account, next);
}

/** Optimistically updates the account and resolves true only for its confirmed PATCH; a patch the engine rejects resolves false. */
export function updateAccountPreferences(patch: Partial<UserPreferencesDto>): Promise<boolean> {
  const account = preferenceAccount;
  if (!account) return Promise.resolve(false);
  let next: string | null;
  try {
    next = prefsEngine.enqueueAccountPatch(JSON.stringify(patch));
  } catch (reason) {
    logFailure("Rejecting a preference change")(reason);
    return Promise.resolve(false);
  }
  if (!next && account.writes.length === 0) return Promise.resolve(false);
  const saved = new Promise<boolean>((resolve) => account.writes.push(resolve));
  prefsSig.set(readPrefsSnapshot());
  if (next) void dispatchPreferenceWrite(account, next);
  return saved;
}

export function reloadAccountPreferences(): Promise<boolean> {
  const account = preferenceAccount;
  if (!account || account.writes.length) return Promise.resolve(false);
  if (account.reload) return account.reload;
  const epoch = prefsEngine.beginLoad();
  if (epoch === null) return Promise.resolve(false);
  account.reload = (async () => {
    try {
      const { text } = await account.request.requestRaw("GET", "/api/v1/preferences", { signal: account.controller.signal });
      if (preferenceAccount !== account) return false;
      if (!prefsEngine.finishLoad(epoch, text)) throw new Error(t("error.load"));
      return true;
    } catch (reason) {
      if (preferenceAccount === account) prefsEngine.failLoad(epoch, preferenceFailure(reason, t("error.load")));
      return false;
    } finally {
      account.reload = undefined;
      if (preferenceAccount === account) prefsSig.set(readPrefsSnapshot());
    }
  })();
  prefsSig.set(readPrefsSnapshot());
  return account.reload;
}

/** Refreshes device speech & microphone capabilities once at boot or settings open. */
export async function refreshDeviceSpeechCapabilities(): Promise<void> {
  try {
    const sysAvail = await Speech.available();
    systemDictationAvailableSig.set(Boolean(sysAvail));
  } catch (reason) {
    logFailure("Checking system dictation")(reason);
    systemDictationAvailableSig.set(false);
  }

  const recorder = new AudioRecorder();
  try {
    microphoneAvailableSig.set(
      recorder.nativeCaptureAvailable || recorder.useBrowserMediaRecorder,
    );
  } finally {
    recorder.dispose();
  }
}

/** Updates server-advertised speech settings (dictation + read-aloud enabled). */
export function setServerSpeechSettings(settings: {
  dictation_enabled?: boolean;
  read_aloud_enabled?: boolean;
}): void {
  if (typeof settings.dictation_enabled === "boolean") {
    serverDictationEnabledSig.set(settings.dictation_enabled);
  }
  if (typeof settings.read_aloud_enabled === "boolean") {
    serverReadAloudEnabledSig.set(settings.read_aloud_enabled);
  }
}

/** Hydrates active session from `GET /api/v1/auth/me` and opens `/api/v1/ws`. */
export async function hydrateSession(): Promise<MePayload | null> {
  const generation = ++sessionGeneration;
  const origin = serverOriginSig();
  const current = () => generation === sessionGeneration && origin === serverOriginSig();
  authLoadingSig.set(true);
  try {
    // Apple's HTTP host can restore its cookie jar independently of the app's
    // bearer store. Native session restoration must also authenticate the socket.
    if (!SecureAuth.usesCookies() && !SecureAuth.getToken(transport.origin)) {
      clearSession();
      return null;
    }
    const me = await transport.get<MePayload>("/api/v1/auth/me");
    if (!current()) return null;
    setPreferenceAccount(me.user.id);
    mainAssistantIdSig.set(me.main_assistant_id);
    botProcessVisibleSig.set(Boolean(me.bot_process_visible));

    const epoch = prefsEngine.beginLoad();
    if (epoch !== null) {
      try {
        prefsEngine.finishLoad(epoch, JSON.stringify(me.preferences));
      } catch (reason) {
        // A server newer than this build must not sign the user out; Settings offers a reload.
        logFailure("Reading account preferences")(reason);
        prefsEngine.failLoad(epoch, t("error.load"));
      }
    }
    prefsSig.set(readPrefsSnapshot());
    sessionUserSig.set(me.user);
    void transport.connectRealtime();
    return me;
  } catch (reason) {
    logFailure("Restoring the session")(reason);
    if (current()) clearSession();
    return null;
  } finally {
    authLoadingSig.set(false);
  }
}

/** Signs in with username & password, persists token securely on native, and hydrates session. */
export async function loginWithPassword(
  username: string,
  password: string,
): Promise<MePayload | null> {
  authLoadingSig.set(true);
  try {
    const res = await transport.post<{ token?: string; user: UserSummary }>(
      "/api/v1/auth/login",
      { username, password },
    );
    if (!SecureAuth.usesCookies()) {
      if (!res.token || !SecureAuth.setToken(transport.origin, res.token)) {
        throw new OchiApiError({ status: 500, code: "login_failed", message: t(res.token ? "error.login" : "error.nativeLogin") });
      }
    }
    return await hydrateSession();
  } finally {
    authLoadingSig.set(false);
  }
}

/** Signs out of the server, clears stored native credentials, and disconnects realtime WS. */
export async function logout(): Promise<void> {
  const user = sessionUserSig();
  const origin = serverOriginSig();
  const generation = ++sessionGeneration;
  const request = preferenceAccount?.request ?? transport;
  setPreferenceAccount(null);
  try {
    await request.send("POST", "/api/v1/auth/logout");
  } catch (reason) {
    // Sign out locally even if the server session already expired.
    logFailure("Signing out of the server")(reason);
  }
  if (user !== sessionUserSig() || generation !== sessionGeneration || origin !== serverOriginSig()) return;
  if (!SecureAuth.usesCookies() && origin) {
    SecureAuth.clearToken(origin);
  }
  await transport.disconnectRealtime();
  if (generation === sessionGeneration) clearSession();
}

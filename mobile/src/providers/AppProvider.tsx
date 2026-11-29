import { errorForDisplay, localizedError, type DisplayError } from "../lib/errors";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type PropsWithChildren } from 'react';
import { Appearance, AppState, useColorScheme } from 'react-native';
import * as SystemUI from 'expo-system-ui';
import { getLocales, useLocales } from 'expo-localization';
import { api, clearCredentials, getAPIBaseURL, restoreCredentials, setAPIBaseURL, setUnauthorizedHandler } from '../lib/api';
import {
  DEFAULT_APPEARANCE, clampTextSize, loadAppearancePrefs,
  saveAllAppearancePrefs, saveDensityPref, saveLookPref, saveReduceMotionPref, saveTextSizePref, saveThemePref,
  type Density,
} from '../lib/appearancePrefs';
import { createConversationCache, type ConversationCache } from '../lib/conversationCache';
import { setReducedMotionOverride } from '../lib/reducedMotion';
import { createSessionListCache, type SessionListCache } from '../lib/sessionList';
import { fonts, resolveTheme, themeColors, type Colors, type Look, type ResolvedTheme, type ThemePreference } from '../lib/theme';
import type { Model, User, UserPreferences } from '../lib/types';
import { preferredChatModel } from '../../../shared/conversation/models';
import { createPreferencesOwner, type PreferencesOwner } from '../../../shared/conversation/preferences';
import {
  getLanguage, isLanguagePreference, rememberLanguage, restoreLanguage,
  setSystemLanguages, useI18n, type LanguagePreference, type Locale,
} from '../lib/i18n';

type AppContextValue = {
  user: User | null;
  authReady: boolean;
  loading: boolean;
  authError: DisplayError;
  theme: ThemePreference;
  look: Look;
  density: Density;
  textSize: number;
  reduceMotion: boolean;
  dark: boolean;
  colors: Colors;
  resolvedTheme: ResolvedTheme;
  fonts: typeof fonts;
  models: Model[];
  preferredModel: Model | undefined;
  selectPreferredModel: (id: string) => Promise<void>;
  preferences: UserPreferences | null;
  updatePreferences: (patch: Partial<UserPreferences>) => Promise<UserPreferences | null>;
  invalidateVersion: number;
  setTheme: (value: ThemePreference) => void;
  setLook: (value: Look) => void;
  setDensity: (value: Density) => void;
  setTextSize: (value: number) => void;
  setReduceMotion: (value: boolean) => void;
  resetAppearance: () => void;
  language: LanguagePreference;
  locale: Locale;
  selectLanguage: (value: LanguagePreference) => Promise<void>;
  refreshCatalog: () => Promise<void>;
  refreshPreferences: () => Promise<void>;
  invalidateLists: () => void;
  conversationCache: ConversationCache;
  signIn: (username: string, password: string, serverURL?: string) => Promise<void>;
  signOut: () => Promise<void>;
};

const Context = createContext<AppContextValue | null>(null);
const ThemeContext = createContext<Pick<
  AppContextValue,
  | 'colors'
  | 'resolvedTheme'
  | 'fonts'
  | 'dark'
  | 'theme'
  | 'look'
  | 'density'
  | 'textSize'
  | 'reduceMotion'
  | 'setTheme'
  | 'setLook'
  | 'setDensity'
  | 'setTextSize'
  | 'setReduceMotion'
  | 'resetAppearance'
> | null>(null);
const SessionListContext = createContext<SessionListCache | null>(null);
const ConversationCacheContext = createContext<ConversationCache | null>(null);

const preferencesTransport = {
  preferences: () => api.preferences(),
  updatePreferences: (patch: Partial<UserPreferences>) => api.updatePreferences(patch),
};

export function AppProvider({ children }: PropsWithChildren) {
  const { language, locale } = useI18n();
  const systemLocales = useLocales();
  const systemTheme = useColorScheme();
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authError, setAuthError] = useState<DisplayError>("");
  const [loading, setLoading] = useState(false);
  const [theme, updateTheme] = useState<ThemePreference>(DEFAULT_APPEARANCE.theme);
  const [look, updateLook] = useState<Look>(DEFAULT_APPEARANCE.look);
  const [density, updateDensity] = useState<Density>(DEFAULT_APPEARANCE.density);
  const [textSize, updateTextSize] = useState<number>(DEFAULT_APPEARANCE.textSize);
  const [reduceMotion, updateReduceMotion] = useState<boolean>(DEFAULT_APPEARANCE.reduceMotion);
  const [models, setModels] = useState<Model[]>([]);
  const [preferences, setPreferences] = useState<UserPreferences | null>(null);
  const accountEpoch = useRef<object | null>(null);
  const preferencesOwnerRef = useRef<PreferencesOwner | null>(null);
  const preferencesUnsubRef = useRef<(() => void) | null>(null);
  const [invalidateVersion, setVersion] = useState(0);
  const refreshedVersion = useRef(invalidateVersion);
  const dark = theme === 'system' ? systemTheme === 'dark' : theme === 'dark';
  const resolvedTheme = useMemo(
    () => resolveTheme({ dark, look, density, textSize }),
    [dark, look, density, textSize],
  );
  const colors = useMemo(() => themeColors(dark, look), [dark, look]);
  const sessionOwner = user ? `${getAPIBaseURL()}\0${user.id}` : '';
  const sessionList = useMemo(() => createSessionListCache((signal) => api.sessionsPage({ limit: 40 }, signal)), [sessionOwner]);
  const conversationCache = useMemo(() => createConversationCache(), [sessionOwner]);

  const attachPreferencesOwner = useCallback((accountKey: string) => {
    preferencesUnsubRef.current?.();
    preferencesUnsubRef.current = null;
    preferencesOwnerRef.current?.deactivate();
    if (!accountKey) {
      preferencesOwnerRef.current = null;
      setPreferences(null);
      return null;
    }
    const owner = createPreferencesOwner(accountKey, preferencesTransport);
    preferencesOwnerRef.current = owner;
    preferencesUnsubRef.current = owner.subscribe(() => {
      if (preferencesOwnerRef.current !== owner) return;
      const next = owner.getSnapshot().preferences;
      setPreferences(next);
      if (next && isLanguagePreference(next.language)) {
        void rememberLanguage(next.language).catch(() => undefined);
      }
    });
    return owner;
  }, []);

  const refreshCatalog = useCallback(async () => {
    const owner = accountEpoch.current;
    const available = await api.models();
    if (owner && accountEpoch.current === owner) setModels(available);
  }, []);
  const refreshPreferences = useCallback(async () => {
    const owner = preferencesOwnerRef.current;
    if (!owner) return;
    await owner.load();
  }, []);
  const updatePreferences = useCallback(async (patch: Partial<UserPreferences>) => {
    const owner = preferencesOwnerRef.current;
    if (!owner) return null;
    return owner.update(patch);
  }, []);
  const preferredModel = preferences ? preferredChatModel(models, preferences.preferred_model_id) : undefined;
  const selectPreferredModel = useCallback(async (id: string) => {
    const owner = preferencesOwnerRef.current;
    if (!owner || !models.some((model) => model.id === id)) throw localizedError("error.selectModel");
    await owner.update({ preferred_model_id: id });
  }, [models]);
  const selectLanguage = useCallback(async (value: LanguagePreference) => {
    if (!isLanguagePreference(value)) return;
    const owner = preferencesOwnerRef.current;
    if (!owner) { await rememberLanguage(value); return; }
    await owner.update({ language: value });
  }, []);
  const invalidateLists = useCallback(() => { setVersion((value) => value + 1); }, []);
  const setTheme = useCallback((value: ThemePreference) => {
    updateTheme(value);
    saveThemePref(value);
  }, []);
  const setLook = useCallback((value: Look) => {
    updateLook(value);
    saveLookPref(value);
  }, []);
  const setDensity = useCallback((value: Density) => {
    updateDensity(value);
    saveDensityPref(value);
  }, []);
  const setTextSize = useCallback((value: number) => {
    const clamped = clampTextSize(value);
    updateTextSize(clamped);
    saveTextSizePref(clamped);
  }, []);
  const setReduceMotion = useCallback((value: boolean) => {
    updateReduceMotion(value);
    setReducedMotionOverride(value ? true : null);
    saveReduceMotionPref(value);
  }, []);
  const resetAppearance = useCallback(() => {
    updateTheme(DEFAULT_APPEARANCE.theme);
    updateLook(DEFAULT_APPEARANCE.look);
    updateDensity(DEFAULT_APPEARANCE.density);
    updateTextSize(DEFAULT_APPEARANCE.textSize);
    updateReduceMotion(DEFAULT_APPEARANCE.reduceMotion);
    setReducedMotionOverride(null);
    saveAllAppearancePrefs(DEFAULT_APPEARANCE);
  }, []);

  useEffect(() => {
    let disposed = false;
    setUnauthorizedHandler(() => {
      if (disposed) return;
      accountEpoch.current = null;
      attachPreferencesOwner('');
      setUser(null); setModels([]);
      void clearCredentials();
    });
    void (async () => {
      try {
        await restoreLanguage(getLocales().map((value) => value.languageTag));
        const savedAppearance = await loadAppearancePrefs();
        if (!disposed) {
          updateTheme(savedAppearance.theme);
          updateLook(savedAppearance.look);
          updateDensity(savedAppearance.density);
          updateTextSize(savedAppearance.textSize);
          updateReduceMotion(savedAppearance.reduceMotion);
          setReducedMotionOverride(savedAppearance.reduceMotion ? true : null);
        }
        if (await restoreCredentials()) {
          const current = await api.me();
          if (disposed) return;
          accountEpoch.current = {};
          attachPreferencesOwner(`${getAPIBaseURL()}\0${current.id}`);
          setUser(current);
          await Promise.all([refreshCatalog(), refreshPreferences()]);
        }
      } catch (reason) {
        if (!disposed && !(reason instanceof Error && 'status' in reason && reason.status === 401)) setAuthError(errorForDisplay(reason, "error.connection"));
      } finally {
        if (!disposed) setAuthReady(true);
      }
    })();
    return () => {
      disposed = true;
      setUnauthorizedHandler(undefined);
      preferencesUnsubRef.current?.();
      preferencesOwnerRef.current?.deactivate();
    };
  }, [attachPreferencesOwner, refreshCatalog, refreshPreferences]);

  useEffect(() => { setSystemLanguages(systemLocales.map((value) => value.languageTag)); }, [systemLocales]);
  // System menus use the window's native traits, not only React theme tokens.
  useEffect(() => { Appearance.setColorScheme(theme === 'system' ? 'unspecified' : theme); }, [theme]);
  useEffect(() => { void SystemUI.setBackgroundColorAsync(colors.canvas); }, [colors.canvas]);
  useEffect(() => {
    if (!user) return;
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        invalidateLists();
        void Promise.all([refreshCatalog(), refreshPreferences()]).catch(() => undefined);
      }
    });
    return () => sub.remove();
  }, [user, refreshCatalog, refreshPreferences, invalidateLists]);

  useEffect(() => {
    if (!sessionOwner) return;
    const foreground = () => AppState.currentState === 'active' || AppState.currentState === null;
    if (foreground()) void sessionList.refresh();
    const timer = setInterval(() => {
      if (foreground()) void sessionList.refresh();
    }, 5000);
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void sessionList.refresh();
      else sessionList.cancel();
    });
    return () => { clearInterval(timer); sub.remove(); sessionList.cancel(); };
  }, [sessionOwner, sessionList]);
  useEffect(() => {
    const changed = refreshedVersion.current !== invalidateVersion;
    refreshedVersion.current = invalidateVersion;
    if (changed && sessionOwner && (AppState.currentState === 'active' || AppState.currentState === null)) {
      // A command can invalidate an already in-flight list; don't reuse its pre-command response.
      sessionList.cancel();
      void sessionList.refresh();
    }
  }, [invalidateVersion, sessionOwner, sessionList]);

  const signIn = useCallback(async (username: string, password: string, serverURL?: string) => {
    setLoading(true); setAuthError('');
    accountEpoch.current = null;
    attachPreferencesOwner('');
    setUser(null); setModels([]);
    try {
      if (serverURL) await setAPIBaseURL(serverURL);
      const current = await api.login(username, password);
      accountEpoch.current = {};
      attachPreferencesOwner(`${getAPIBaseURL()}\0${current.id}`);
      void rememberLanguage(getLanguage()).catch(() => undefined);
      setUser(current);
      await Promise.all([refreshCatalog(), refreshPreferences()]);
      invalidateLists();
    } finally { setLoading(false); }
  }, [attachPreferencesOwner, refreshCatalog, refreshPreferences, invalidateLists]);

  const signOut = useCallback(async () => {
    accountEpoch.current = null;
    attachPreferencesOwner('');
    try { await api.logout(); }
    finally {
      await clearCredentials();
      setUser(null); setModels([]); invalidateLists();
    }
  }, [attachPreferencesOwner, invalidateLists]);

  const value = useMemo(() => ({
    user, authReady, loading, authError,
    theme, look, density, textSize, reduceMotion, dark, colors, resolvedTheme, fonts,
    models, preferredModel, selectPreferredModel, preferences, updatePreferences,
    language, locale, selectLanguage,
    invalidateVersion, setTheme, setLook, setDensity, setTextSize, setReduceMotion, resetAppearance,
    refreshCatalog, refreshPreferences, invalidateLists, conversationCache, signIn, signOut,
  }), [
    user, authReady, loading, authError,
    theme, look, density, textSize, reduceMotion, dark, colors, resolvedTheme,
    models, preferredModel, selectPreferredModel, preferences, updatePreferences,
    language, locale, selectLanguage,
    invalidateVersion, setTheme, setLook, setDensity, setTextSize, setReduceMotion, resetAppearance,
    refreshCatalog, refreshPreferences, invalidateLists, conversationCache, signIn, signOut,
  ]);

  const themeValue = useMemo(() => ({
    colors, resolvedTheme, fonts, dark, theme, look, density, textSize, reduceMotion,
    setTheme, setLook, setDensity, setTextSize, setReduceMotion, resetAppearance,
  }), [
    colors, resolvedTheme, dark, theme, look, density, textSize, reduceMotion,
    setTheme, setLook, setDensity, setTextSize, setReduceMotion, resetAppearance, locale,
  ]);
  return (
    <Context.Provider value={value}>
      <ThemeContext.Provider value={themeValue}>
        <SessionListContext.Provider value={sessionList}>
          <ConversationCacheContext.Provider value={conversationCache}>
            {children}
          </ConversationCacheContext.Provider>
        </SessionListContext.Provider>
      </ThemeContext.Provider>
    </Context.Provider>
  );
}

export function useApp() {
  const value = useContext(Context);
  if (!value) throw new Error('AppProvider is missing');
  return value;
}

export function useTheme() {
  const value = useContext(ThemeContext);
  if (!value) throw new Error('AppProvider is missing');
  return value;
}

export function useConversationCache() {
  return useContext(ConversationCacheContext) ?? undefined;
}

export function useSessionList() {
  const cache = useContext(SessionListContext);
  if (!cache) throw new Error('AppProvider is missing');
  const snapshot = useSyncExternalStore(cache.subscribe, cache.getSnapshot, cache.getSnapshot);
  return { ...snapshot, cache };
}

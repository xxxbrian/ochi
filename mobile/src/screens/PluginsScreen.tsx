import { errorForDisplay, errorText, type DisplayError } from "../lib/errors";
import { t, useI18n } from "../lib/i18n";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  AppState,
  FlatList,
  Pressable,
  StyleSheet,
  Switch,
  View,
} from "react-native";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { LockKeyhole, Plug, Puzzle, RefreshCw, type LucideIcon } from "lucide-react-native";
import { useFocusEffect } from "expo-router";
import { api, getAPIBaseURL } from "../lib/api";
import { haptics } from "../lib/haptics";
import type { ApiError, Plugin } from "../lib/types";
import { useApp, useTheme } from "../providers/AppProvider";
import { AppText } from "../components/ScreenChrome";
import { SettingsHeader, SettingsPage, settingsStyles } from "../components/SettingsChrome";
import {
  EmptyState,
  ErrorBanner,
  SavedChip,
  SkelRows,
  toast,
  uiFont,
  useLoopClock,
} from "../ui/Primitives";

type PluginState = {
  owner: string;
  items: Plugin[];
  loaded: boolean;
  refreshing: boolean;
  pending: string[];
  error: DisplayError;
};
type RequestScope = {
  owner: string;
  active: boolean;
  /** A failed switch change showed the catalog moved on; reload it once the other changes settle. */
  needsRefresh: boolean;
  refresh?: AbortController;
  changes: Map<string, AbortController>;
};

const SAVED_MS = 1500;
/** Locked, removed or conflicting plugins: the catalog changed since the list loaded. */
const CATALOG_CHANGED = [403, 404, 409];

const initialState = (owner: string): PluginState => ({
  owner,
  items: [],
  loaded: false,
  refreshing: false,
  pending: [],
  error: "",
});
const isLocked = (plugin: Plugin) => plugin.default_enabled || Boolean(plugin.locked);
const isEnabled = (plugin: Plugin) => plugin.enabled && (isLocked(plugin) || Boolean(plugin.effective_enabled));

function Pill({ icon: Icon, label, tone }: { icon?: LucideIcon; label: string; tone?: "accent" }) {
  const { resolvedTheme: rt } = useTheme();
  const c = rt.colors;
  const ink = tone === "accent" ? c.ink : c.ink2;
  return (
    <View style={[styles.pill, {
      borderRadius: rt.radius.pill,
      paddingHorizontal: rt.space["2"],
      gap: rt.space["1"],
      backgroundColor: tone === "accent" ? c.accentSoft : c.hover,
    }]}>
      {Icon ? <Icon size={11} strokeWidth={2} color={ink} /> : null}
      <AppText size={rt.scaledType.xs} numberOfLines={1} style={{ color: ink, fontFamily: uiFont(rt, "medium") }}>{label}</AppText>
    </View>
  );
}

/** The refresh glyph turns gently while a reload is in flight; it holds still under reduced motion. */
function RefreshButton({ spinning, disabled, onPress }: { spinning: boolean; disabled: boolean; onPress: () => void }) {
  const { resolvedTheme: rt } = useTheme();
  const clock = useLoopClock(1100, spinning);
  const turn = useAnimatedStyle(() => ({ transform: [{ rotate: `${clock.value * 360}deg` }] }));
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("plugins.refresh")}
      accessibilityState={{ disabled, busy: spinning }}
      disabled={disabled}
      hitSlop={4}
      onPress={() => { haptics.tap(); onPress(); }}
      style={({ pressed }) => [styles.refresh, {
        borderRadius: rt.radius.pill,
        backgroundColor: pressed ? rt.colors.active : rt.colors.hover,
        opacity: disabled ? 0.4 : 1,
      }]}
    >
      <Animated.View style={turn}>
        <RefreshCw size={18} strokeWidth={1.8} color={rt.colors.ink} />
      </Animated.View>
    </Pressable>
  );
}

function PluginRow({ item, first, last, locked, enabled, pending, onToggle }: {
  item: Plugin;
  first: boolean;
  last: boolean;
  locked: boolean;
  enabled: boolean;
  pending: boolean;
  onToggle: (enabled: boolean) => void;
}) {
  const { resolvedTheme: rt } = useTheme();
  const c = rt.colors;
  const skills = item.skill_ids?.length ?? 0;
  const servers = item.mcp_ids?.length ?? 0;
  const pills: ReactNode[] = [];
  if (skills > 0) pills.push(<Pill key="skills" icon={Puzzle} label={t("plugins.skillCount", { count: skills })} />);
  if (servers > 0) pills.push(<Pill key="mcp" icon={Plug} label={t("plugins.mcpCount", { count: servers })} />);
  if (locked) pills.push(<Pill key="locked" icon={LockKeyhole} tone="accent" label={t("plugin.adminEnabled")} />);
  return (
    <View style={[
      styles.row,
      {
        backgroundColor: c.raised,
        borderColor: c.line,
        borderLeftWidth: StyleSheet.hairlineWidth,
        borderRightWidth: StyleSheet.hairlineWidth,
        paddingHorizontal: rt.space["4"],
        paddingVertical: rt.space["3"] + 2,
        gap: rt.space["3"],
      },
      first && { borderTopWidth: StyleSheet.hairlineWidth, borderTopLeftRadius: rt.radius.panel, borderTopRightRadius: rt.radius.panel },
      last && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomLeftRadius: rt.radius.panel, borderBottomRightRadius: rt.radius.panel },
    ]}>
      <View style={[styles.icon, { borderRadius: rt.radius.md, backgroundColor: c.hover }]}>
        <Puzzle size={16} strokeWidth={1.8} color={c.muted} />
      </View>
      <View style={[styles.detail, { gap: rt.space["1"] }]}>
        <AppText size={rt.scaledType.ui} style={{ color: c.ink, fontFamily: uiFont(rt, "medium") }}>{item.name}</AppText>
        {item.description ? (
          <AppText size={rt.scaledType.sm} style={{ color: c.muted, fontFamily: uiFont(rt) }}>{item.description}</AppText>
        ) : null}
        {pills.length ? <View style={[styles.pills, { gap: rt.space["2"], paddingTop: rt.space["1"] }]}>{pills}</View> : null}
      </View>
      <View style={styles.control}>
        <Switch
          accessibilityLabel={item.name}
          accessibilityHint={locked ? t("plugin.required") : undefined}
          accessibilityState={{ disabled: locked || pending, checked: enabled, busy: pending }}
          value={enabled}
          disabled={locked || pending}
          onValueChange={onToggle}
          trackColor={{ false: c.lineStrong, true: c.accent }}
          ios_backgroundColor={c.lineStrong}
          thumbColor={enabled ? c.accentInk : c.raised}
        />
      </View>
      {!last ? <View style={[styles.separator, { backgroundColor: c.line, left: rt.space["4"], right: rt.space["4"] }]} /> : null}
    </View>
  );
}

export function PluginsScreen() {
  useI18n();
  const { user } = useApp();
  const { resolvedTheme: rt } = useTheme();
  const c = rt.colors;
  const owner = user ? `${getAPIBaseURL()}\0${user.id}` : "";
  const [state, setState] = useState(() => initialState(owner));
  const [saved, setSaved] = useState(false);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ownerRef = useRef(owner);
  const stateRef = useRef(state);
  const scopeRef = useRef<RequestScope | null>(null);
  ownerRef.current = owner;
  stateRef.current = state;
  const current = useCallback((scope: RequestScope) =>
    scope.active && scopeRef.current === scope && ownerRef.current === scope.owner, []);

  useEffect(() => () => { if (savedTimer.current) clearTimeout(savedTimer.current); }, []);
  const flashSaved = useCallback(() => {
    setSaved(true);
    if (savedTimer.current) clearTimeout(savedTimer.current);
    savedTimer.current = setTimeout(() => setSaved(false), SAVED_MS);
  }, []);

  const refresh = useCallback(async (scope = scopeRef.current) => {
    if (!scope || !current(scope) || scope.changes.size) return;
    scope.refresh?.abort();
    const controller = new AbortController();
    scope.refresh = controller;
    setState((previous) => ({
      ...(previous.owner === scope.owner ? previous : initialState(scope.owner)),
      refreshing: true,
      error: "",
    }));
    try {
      const items = await api.plugins(controller.signal);
      if (!current(scope) || controller.signal.aborted || scope.refresh !== controller) return;
      setState((previous) => ({ ...previous, items: items.filter((item) => item.enabled), loaded: true }));
    } catch (reason) {
      if (!current(scope) || controller.signal.aborted || scope.refresh !== controller) return;
      setState((previous) => ({ ...previous, error: errorForDisplay(reason, "error.load") }));
    } finally {
      if (current(scope) && scope.refresh === controller) {
        scope.refresh = undefined;
        setState((previous) => ({ ...previous, refreshing: false }));
      }
    }
  }, [current]);

  useFocusEffect(useCallback(() => {
    if (!owner) return;
    const scope: RequestScope = { owner, active: true, needsRefresh: false, changes: new Map() };
    scopeRef.current = scope;
    setState((previous) => ({
      ...(previous.owner === owner ? previous : initialState(owner)),
      pending: [],
    }));
    void refresh(scope);
    const subscription = AppState.addEventListener("change", (status) => {
      if (status === "active") void refresh(scope);
    });
    return () => {
      scope.active = false;
      scope.refresh?.abort();
      scope.changes.forEach((controller) => controller.abort());
      subscription.remove();
      if (scopeRef.current === scope) scopeRef.current = null;
    };
  }, [owner, refresh]));

  const toggle = useCallback(async (pluginId: string, enabled: boolean, expectedOwner: string) => {
    const scope = scopeRef.current;
    if (!scope || !current(scope) || scope.owner !== expectedOwner || scope.changes.has(pluginId)) return;
    const before = stateRef.current.owner === scope.owner
      ? stateRef.current.items.find((item) => item.id === pluginId)
      : undefined;
    if (!before || !before.enabled || isLocked(before) || isEnabled(before) === enabled) return;
    // An older list response must not undo an in-flight switch change.
    scope.refresh?.abort();
    scope.refresh = undefined;
    const controller = new AbortController();
    scope.changes.set(pluginId, controller);
    setState((previous) => ({
      ...previous,
      items: previous.items.map((item) => item.id === pluginId ? { ...item, effective_enabled: enabled } : item),
      pending: [...scope.changes.keys()],
      refreshing: false,
      error: "",
    }));
    try {
      const updated = await api.updatePlugin(pluginId, enabled, controller.signal);
      if (!current(scope) || controller.signal.aborted) return;
      setState((previous) => ({
        ...previous,
        items: previous.items.map((item) => item.id === pluginId ? updated : item).filter((item) => item.enabled),
      }));
      haptics.select();
      flashSaved();
    } catch (reason) {
      if (!current(scope) || controller.signal.aborted) return;
      const failure = errorForDisplay(reason, "error.save");
      setState((previous) => ({
        ...previous,
        items: previous.items.map((item) => item.id === pluginId ? before : item),
        error: failure,
      }));
      haptics.error();
      toast(errorText(failure), { icon: "error" });
      // A catalog change may have locked or removed the switch since it loaded.
      if (CATALOG_CHANGED.includes((reason as ApiError | null)?.status ?? 0)) scope.needsRefresh = true;
    } finally {
      scope.changes.delete(pluginId);
      if (current(scope)) {
        setState((previous) => ({ ...previous, pending: [...scope.changes.keys()] }));
        if (!scope.changes.size && scope.needsRefresh) {
          scope.needsRefresh = false;
          void refresh(scope);
        }
      }
    }
  }, [current, flashSaved, refresh]);

  const view = state.owner === owner ? state : initialState(owner);
  const busy = view.pending.length > 0;
  const loading = !view.loaded && !view.error;
  return (
    <SettingsPage>
      <SettingsHeader
        title={t("plugin.title")}
        right={<RefreshButton spinning={view.refreshing} disabled={busy || view.refreshing} onPress={() => void refresh()} />}
      />
      <FlatList
        data={loading ? [] : view.items}
        keyExtractor={(item) => item.id}
        refreshing={view.loaded && view.refreshing}
        onRefresh={() => void refresh()}
        contentContainerStyle={settingsStyles.content}
        ListHeaderComponent={
          <View style={{ gap: rt.space["3"], marginBottom: view.items.length || view.error ? rt.space["3"] : 0 }}>
            {view.loaded && view.items.length ? (
              <View style={[styles.headerRow, { paddingHorizontal: rt.space["1"], gap: rt.space["2"] }]}>
                <AppText size={rt.scaledType.sm} style={{ color: c.muted, fontFamily: uiFont(rt, "medium") }}>
                  {t("plugin.title")}
                </AppText>
                <View style={[styles.count, { borderRadius: rt.radius.pill, backgroundColor: c.hover, paddingHorizontal: rt.space["2"] }]}>
                  <AppText size={rt.scaledType.xs} style={{ color: c.ink2, fontFamily: uiFont(rt, "medium") }}>{view.items.length}</AppText>
                </View>
                <View style={styles.spacer} />
                <SavedChip visible={saved} label={t("settings.saved")} />
              </View>
            ) : null}
            {view.error ? <ErrorBanner message={errorText(view.error)} onRetry={() => void refresh()} retryLabel={t("common.retry")} /> : null}
          </View>
        }
        ListEmptyComponent={
          loading ? (
            <SkelRows count={4} style={{ paddingHorizontal: rt.space["2"], paddingTop: rt.space["2"] }} />
          ) : view.error ? undefined : (
            <EmptyState icon={Puzzle} title={t("plugin.none")} subtitle={t("plugins.emptyHint")} />
          )
        }
        ListFooterComponent={
          view.loaded && view.items.length ? (
            <AppText size={rt.scaledType.xs} style={{ color: c.muted, fontFamily: uiFont(rt), paddingHorizontal: rt.space["4"], paddingTop: rt.space["3"] }}>
              {t("plugins.note")}
            </AppText>
          ) : undefined
        }
        renderItem={({ item, index }) => (
          <PluginRow
            item={item}
            first={index === 0}
            last={index === view.items.length - 1}
            locked={isLocked(item)}
            enabled={isEnabled(item)}
            pending={view.pending.includes(item.id)}
            onToggle={(next) => void toggle(item.id, next, owner)}
          />
        )}
      />
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  row: { minHeight: 72, flexDirection: "row", alignItems: "center" },
  icon: { width: 32, height: 32, alignItems: "center", justifyContent: "center", alignSelf: "flex-start" },
  detail: { flex: 1 },
  pills: { flexDirection: "row", flexWrap: "wrap", alignItems: "center" },
  pill: { height: 20, flexDirection: "row", alignItems: "center" },
  control: { justifyContent: "center", minHeight: 44 },
  separator: { position: "absolute", bottom: 0, height: StyleSheet.hairlineWidth },
  headerRow: { flexDirection: "row", alignItems: "center", minHeight: 24 },
  count: { height: 18, minWidth: 18, alignItems: "center", justifyContent: "center" },
  spacer: { flex: 1 },
  refresh: { width: 42, height: 42, alignItems: "center", justifyContent: "center" },
});

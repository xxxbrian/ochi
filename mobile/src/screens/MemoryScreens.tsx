import { errorForDisplay, errorText, localizedError, type DisplayError } from "../lib/errors";
import { formatDate, formatRelativeTime, t, useI18n } from "../lib/i18n";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  TextInput,
  View,
} from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import {
  ArrowUpRight,
  Brain,
  ChevronDown,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react-native";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { KeyboardAvoidingView, KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { api } from "../lib/api";
import { haptics } from "../lib/haptics";
import { useReducedMotion } from "../lib/reducedMotion";
import type { Memory, Project } from "../lib/types";
import { useApp, useTheme } from "../providers/AppProvider";
import { IconButton } from "../ui/IconButton";
import { MenuTrigger } from "../ui/MenuTrigger";
import { AppText, Button, Field } from "../components/ScreenChrome";
import { SettingsHeader, SettingsPage, settingsStyles } from "../components/SettingsChrome";
import {
  EmptyState,
  ErrorBanner,
  SavedChip,
  SkelRows,
  bezier,
  dismissToast,
  toast,
  uiFont,
} from "../ui/Primitives";

type Kind = NonNullable<Memory["kind"]>;
type KindFilter = "all" | Kind;
/** `all`, `user` (personal) or a project id. */
type ScopeFilter = string;

const UNDO_MS = 6000;
const SAVED_MS = 1500;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const KINDS: Kind[] = ["fact", "preference", "session_summary", "project_summary"];
const EDITABLE_KINDS: Kind[] = ["fact", "preference"];

function kindLabel(kind: Kind | undefined) {
  switch (kind) {
    case "preference": return t("memory.preference");
    case "session_summary": return t("memory.sessionSummary");
    case "project_summary": return t("memory.projectSummary");
    default: return t("memory.fact");
  }
}

/** Relative stamps for the first five weeks, then a short date. */
function stamp(value: string): string {
  const time = new Date(value).getTime();
  if (Number.isNaN(time)) return formatDate(value);
  const age = Math.max(0, Date.now() - time);
  if (age < MINUTE) return formatRelativeTime(0, "minute");
  if (age < HOUR) return formatRelativeTime(-Math.floor(age / MINUTE), "minute");
  if (age < DAY) return formatRelativeTime(-Math.floor(age / HOUR), "hour");
  if (age < WEEK) return formatRelativeTime(-Math.floor(age / DAY), "day");
  if (age < 5 * WEEK) return formatRelativeTime(-Math.floor(age / WEEK), "week");
  return formatDate(value, { year: "numeric", month: "short", day: "numeric" });
}

function sourceLabel(source: Memory["source"]) {
  if (source === "user") return t("memory.manual");
  if (source === "agent") return t("memory.agent");
  if (source === "automatic") return t("memory.automatic");
  return "";
}

/** Projects name the scope of a memory; a failed load only degrades names, never blocks the list. */
function useProjects() {
  const [projects, setProjects] = useState<Project[]>([]);
  useEffect(() => {
    let alive = true;
    void api.projects().then((value) => { if (alive) setProjects(value ?? []); }).catch(() => undefined);
    return () => { alive = false; };
  }, []);
  return projects;
}

// ---- shared pieces -----------------------------------------------------------------------------------------------------

function Chip({ label, selected, onPress, disabled }: { label: string; selected: boolean; onPress: () => void; disabled?: boolean }) {
  const { resolvedTheme: rt } = useTheme();
  const c = rt.colors;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      hitSlop={{ top: 8, bottom: 8, left: 2, right: 2 }}
      onPress={() => { haptics.select(); onPress(); }}
      style={({ pressed }) => [
        styles.chip,
        {
          height: rt.scaledControl.compact,
          paddingHorizontal: rt.space["3"],
          borderRadius: rt.radius.pill,
          borderColor: selected ? c.lineStrong : c.line,
          backgroundColor: selected ? c.hover : pressed ? c.hover : "transparent",
          opacity: disabled ? 0.4 : 1,
        },
      ]}
    >
      <AppText
        size={rt.scaledType.sm}
        numberOfLines={1}
        style={{ color: selected ? c.ink : c.muted, fontFamily: uiFont(rt, selected ? "medium" : "regular") }}
      >
        {label}
      </AppText>
    </Pressable>
  );
}

function ChipRow({ label, children }: { label: string; children: ReactNode }) {
  const { resolvedTheme: rt } = useTheme();
  return (
    <ScrollView
      horizontal
      accessibilityLabel={label}
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={[styles.chipRow, { gap: rt.space["2"] }]}
    >
      {children}
    </ScrollView>
  );
}

function Pill({ label, tone }: { label: string; tone?: "accent" }) {
  const { resolvedTheme: rt } = useTheme();
  const c = rt.colors;
  return (
    <View style={[styles.pill, {
      borderRadius: rt.radius.pill,
      paddingHorizontal: rt.space["2"],
      backgroundColor: tone === "accent" ? c.accentSoft : c.hover,
    }]}>
      <AppText
        size={rt.scaledType.xs}
        numberOfLines={1}
        style={{ color: tone === "accent" ? c.ink : c.ink2, fontFamily: uiFont(rt, "medium") }}
      >
        {label}
      </AppText>
    </View>
  );
}

function Excerpt({ text }: { text: string }) {
  const { resolvedTheme: rt } = useTheme();
  const reduced = useReducedMotion();
  const [open, setOpen] = useState(false);
  const progress = useSharedValue(0);
  useEffect(() => {
    const target = open ? 1 : 0;
    progress.value = reduced ? target : withTiming(target, { duration: rt.motion.fast, easing: bezier(rt.motion.easeOut) });
  }, [open, progress, reduced, rt.motion.easeOut, rt.motion.fast]);
  const chevron = useAnimatedStyle(() => ({ transform: [{ rotate: `${progress.value * 180}deg` }] }));
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        hitSlop={{ top: 10, bottom: 10, right: 16 }}
        onPress={() => { haptics.tap(); setOpen((value) => !value); }}
        style={({ pressed }) => [styles.inline, { gap: rt.space["1"], opacity: pressed ? 0.6 : 1 }]}
      >
        <AppText size={rt.scaledType.xs} style={{ color: rt.colors.muted, fontFamily: uiFont(rt, "medium") }}>
          {t("memory.sourceExcerpt")}
        </AppText>
        <Animated.View style={chevron}>
          <ChevronDown size={13} strokeWidth={2} color={rt.colors.muted} />
        </Animated.View>
      </Pressable>
      {open ? (
        <View style={[styles.quote, {
          marginTop: rt.space["2"],
          paddingLeft: rt.space["3"],
          borderLeftColor: rt.colors.lineStrong,
        }]}>
          <AppText size={rt.scaledType.sm} style={{ color: rt.colors.ink2, fontFamily: uiFont(rt) }}>{text}</AppText>
        </View>
      ) : null}
    </View>
  );
}

const MemoryRow = memo(function MemoryRow({ item, projectName, first, last, onDelete }: {
  item: Memory;
  projectName?: string;
  first: boolean;
  last: boolean;
  onDelete: (memory: Memory) => void;
}) {
  const { resolvedTheme: rt } = useTheme();
  const c = rt.colors;
  const when = item.updated_at ?? item.created_at;
  const source = sourceLabel(item.source);
  const meta: string[] = [stamp(when)];
  if (item.project_id) meta.push(projectName ?? t("memory.scope"));
  if (source) meta.push(source);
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
        gap: rt.space["2"],
      },
      first && { borderTopWidth: StyleSheet.hairlineWidth, borderTopLeftRadius: rt.radius.panel, borderTopRightRadius: rt.radius.panel },
      last && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomLeftRadius: rt.radius.panel, borderBottomRightRadius: rt.radius.panel },
    ]}>
      <View style={[styles.rowMain, { gap: rt.space["2"] }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${t("memory.edit")}: ${item.content}`}
          onPress={() => router.push(`/settings/memory/${item.id}`)}
          style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
        >
          <AppText size={rt.scaledType.ui} style={{ color: c.ink, fontFamily: uiFont(rt) }}>{item.content}</AppText>
        </Pressable>
        <View style={[styles.meta, { gap: rt.space["2"] }]}>
          <Pill label={kindLabel(item.kind)} tone={item.kind === "preference" ? "accent" : undefined} />
          <AppText size={rt.scaledType.xs} numberOfLines={1} style={{ color: c.muted, fontFamily: uiFont(rt), flexShrink: 1 }}>
            {meta.join(" · ")}
          </AppText>
        </View>
        {item.source_session_id ? (
          <Pressable
            accessibilityRole="link"
            hitSlop={{ top: 10, bottom: 10, right: 16 }}
            onPress={() => { haptics.tap(); router.push(`/c/${item.source_session_id}`); }}
            style={({ pressed }) => [styles.inline, { gap: rt.space["1"], opacity: pressed ? 0.6 : 1 }]}
          >
            <AppText size={rt.scaledType.xs} style={{ color: c.ink2, fontFamily: uiFont(rt, "medium") }}>
              {t("memory.sourceConversation")}
            </AppText>
            <ArrowUpRight size={12} strokeWidth={2} color={c.ink2} />
          </Pressable>
        ) : null}
        {item.source_excerpt ? <Excerpt text={item.source_excerpt} /> : null}
      </View>
      <MenuTrigger
        label={t("memory.options")}
        items={[
          { key: "edit", title: t("common.edit"), icon: Pencil, onPress: () => router.push(`/settings/memory/${item.id}`) },
          { key: "delete", title: t("common.delete"), icon: Trash2, danger: true, onPress: () => onDelete(item) },
        ]}
      >
        <View style={styles.menuButton}>
          <MoreHorizontal size={20} color={c.muted} />
        </View>
      </MenuTrigger>
      {!last ? <View style={[styles.separator, { backgroundColor: c.line, left: rt.space["4"], right: rt.space["4"] }]} /> : null}
    </View>
  );
});

// ---- list --------------------------------------------------------------------------------------------------------------

type PendingDelete = { memory: Memory; timer?: ReturnType<typeof setTimeout>; toastId: number };

export function MemoriesScreen() {
  useI18n();
  const { preferences, updatePreferences } = useApp();
  const { resolvedTheme: rt } = useTheme();
  const c = rt.colors;
  const projects = useProjects();
  const [items, setItems] = useState<Memory[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<KindFilter>("all");
  const [scope, setScope] = useState<ScopeFilter>("all");
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<DisplayError>("");
  const mounted = useRef(true);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef(new Map<string, PendingDelete>());

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setItems(await api.memories(undefined, query));
      setError("");
    } catch (reason) {
      setError(errorForDisplay(reason, "error.load"));
    } finally {
      setLoading(false);
      setLoaded(true);
    }
  }, [query]);
  useFocusEffect(
    useCallback(() => {
      const timer = setTimeout(() => void refresh(), query ? 230 : 0);
      return () => clearTimeout(timer);
    }, [refresh, query]),
  );

  const unhide = useCallback((id: string) => {
    setHidden((previous) => {
      if (!previous.has(id)) return previous;
      const next = new Set(previous);
      next.delete(id);
      return next;
    });
  }, []);

  const flashSaved = useCallback(() => {
    setSaved(true);
    if (savedTimer.current) clearTimeout(savedTimer.current);
    savedTimer.current = setTimeout(() => setSaved(false), SAVED_MS);
  }, []);

  /** Sends the delete now. Called when the Undo window closes, when another delete starts, or when the screen unmounts. */
  const commit = useCallback(async (id: string, closeToast: boolean) => {
    const entry = pending.current.get(id);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    pending.current.delete(id);
    if (closeToast) dismissToast(entry.toastId);
    try {
      await api.deleteMemory(id);
      if (!mounted.current) return;
      setItems((previous) => previous.filter((memory) => memory.id !== id));
      unhide(id);
    } catch {
      if (mounted.current) unhide(id);
      haptics.error();
      toast(t("memory.deleteFailed"), { icon: "error" });
    }
  }, [unhide]);

  const restore = useCallback((id: string) => {
    const entry = pending.current.get(id);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    pending.current.delete(id);
    unhide(id);
    haptics.select();
  }, [unhide]);

  const remove = useCallback((memory: Memory) => {
    if (pending.current.has(memory.id)) return;
    // One Undo window at a time: an earlier delete is committed before the next toast takes its place.
    for (const id of [...pending.current.keys()]) void commit(id, true);
    haptics.warning();
    setHidden((previous) => new Set(previous).add(memory.id));
    const entry: PendingDelete = { memory, toastId: 0 };
    pending.current.set(memory.id, entry);
    entry.toastId = toast(t("memory.deleted"), {
      icon: "info",
      durationMs: UNDO_MS,
      action: { label: t("common.undo"), onPress: () => restore(memory.id) },
      // Start the commit deadline only once the Undo toast is actually visible to the user.
      onShow: (visibleDurationMs) => {
        if (pending.current.get(memory.id) !== entry) return;
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = setTimeout(() => void commit(memory.id, true), visibleDurationMs);
      },
    });
  }, [commit, restore]);

  useEffect(() => {
    mounted.current = true;
    const queue = pending.current;
    return () => {
      mounted.current = false;
      if (savedTimer.current) clearTimeout(savedTimer.current);
      // Leaving the screen must not lose a delete that is still inside its Undo window.
      for (const id of [...queue.keys()]) void commit(id, true);
    };
  }, [commit]);

  async function toggle(enabled: boolean) {
    haptics.select();
    try {
      // The preferences owner applies the change optimistically and rolls it back when the request fails.
      const result = await updatePreferences({ memory_enabled: enabled });
      if (result) flashSaved();
    } catch (reason) {
      haptics.error();
      toast(errorText(errorForDisplay(reason, "error.save")), { icon: "error" });
    }
  }

  const projectNames = useMemo(() => new Map(projects.map((project) => [project.id, project.name])), [projects]);
  const visible = useMemo(
    () => items.filter((item) =>
      !hidden.has(item.id) &&
      (kind === "all" || item.kind === kind) &&
      (scope === "all" || (scope === "user" ? !item.project_id : item.project_id === scope))),
    [items, hidden, kind, scope],
  );
  const filtersActive = kind !== "all" || scope !== "all";
  const searching = filtersActive || query.trim() !== "";
  const resetFilters = () => { haptics.select(); setKind("all"); setScope("all"); };
  const enabled = preferences?.memory_enabled ?? true;
  const initialLoad = !loaded && !error;

  return (
    <SettingsPage>
      <SettingsHeader
        title={t("memory.title")}
        right={
          <IconButton
            icon={Plus}
            label={t("memory.add")}
            variant="glass"
            size={42}
            onPress={() => router.push("/settings/memory/new")}
          />
        }
      />
      <KeyboardAvoidingView behavior="padding" automaticOffset style={styles.flex}>
        <FlatList
          data={initialLoad ? [] : visible}
          keyExtractor={(item) => item.id}
          refreshing={loaded && loading}
          onRefresh={() => void refresh()}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={settingsStyles.content}
          ListHeaderComponent={
            <View style={{ gap: rt.space["3"], marginBottom: rt.space["3"] }}>
              <View style={[styles.toggleCard, {
                backgroundColor: c.raised,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: c.line,
                borderRadius: rt.radius.panel,
                paddingHorizontal: rt.space["4"],
                minHeight: rt.scaledControl.rowLg,
                gap: rt.space["3"],
              }]}>
                <Brain size={20} strokeWidth={1.8} color={c.muted} />
                <AppText size={rt.scaledType.ui} style={{ color: c.ink, fontFamily: uiFont(rt), flex: 1 }}>
                  {t("process.saveMemory")}
                </AppText>
                <SavedChip visible={saved} label={t("settings.saved")} />
                <Switch
                  accessibilityLabel={t("process.saveMemory")}
                  value={enabled}
                  disabled={!preferences}
                  onValueChange={(next) => void toggle(next)}
                  trackColor={{ false: c.lineStrong, true: c.accent }}
                  ios_backgroundColor={c.lineStrong}
                  thumbColor={enabled ? c.accentInk : c.raised}
                />
              </View>
              <View style={[styles.search, {
                height: rt.scaledControl.normal,
                borderRadius: rt.radius.field,
                backgroundColor: c.field,
                borderColor: c.line,
                paddingHorizontal: rt.space["3"],
                gap: rt.space["2"],
              }]}>
                <Search size={15} strokeWidth={1.8} color={c.subtle} />
                <TextInput
                  disableFullscreenUI
                  accessibilityLabel={t("memory.search")}
                  value={query}
                  onChangeText={setQuery}
                  placeholder={t("memory.search")}
                  placeholderTextColor={c.subtle}
                  selectionColor={c.ink}
                  returnKeyType="search"
                  autoCorrect={false}
                  style={[styles.searchInput, { color: c.ink, fontFamily: uiFont(rt), fontSize: rt.scaledType.ui }]}
                />
                {query ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("common.reset")}
                    hitSlop={8}
                    onPress={() => { haptics.tap(); setQuery(""); }}
                  >
                    <X size={15} strokeWidth={2} color={c.muted} />
                  </Pressable>
                ) : null}
              </View>
              <View accessibilityLabel={t("memory.filter")} style={{ gap: rt.space["2"] }}>
                <ChipRow label={t("memory.kind")}>
                  <Chip label={t("memory.allKinds")} selected={kind === "all"} onPress={() => setKind("all")} />
                  {KINDS.map((value) => (
                    <Chip key={value} label={kindLabel(value)} selected={kind === value} onPress={() => setKind(value)} />
                  ))}
                </ChipRow>
                <ChipRow label={t("memory.scopeLabel")}>
                  <Chip label={t("memory.allScopes")} selected={scope === "all"} onPress={() => setScope("all")} />
                  <Chip label={t("memory.personal")} selected={scope === "user"} onPress={() => setScope("user")} />
                  {projects.map((project) => (
                    <Chip key={project.id} label={project.name} selected={scope === project.id} onPress={() => setScope(project.id)} />
                  ))}
                </ChipRow>
                {filtersActive ? (
                  <Pressable
                    accessibilityRole="button"
                    hitSlop={8}
                    onPress={resetFilters}
                    style={({ pressed }) => [styles.reset, { opacity: pressed ? 0.6 : 1 }]}
                  >
                    <AppText size={rt.scaledType.sm} style={{ color: c.muted, fontFamily: uiFont(rt, "medium") }}>
                      {t("memory.resetFilters")}
                    </AppText>
                  </Pressable>
                ) : null}
              </View>
              {error ? <ErrorBanner message={errorText(error)} onRetry={() => void refresh()} retryLabel={t("common.retry")} /> : null}
            </View>
          }
          renderItem={({ item, index }) => (
            <MemoryRow
              item={item}
              projectName={item.project_id ? projectNames.get(item.project_id) : undefined}
              first={index === 0}
              last={index === visible.length - 1}
              onDelete={remove}
            />
          )}
          ListEmptyComponent={
            initialLoad ? (
              <SkelRows count={4} style={{ paddingHorizontal: rt.space["2"], paddingTop: rt.space["2"] }} />
            ) : error && !items.length ? undefined : (
              <EmptyState
                icon={searching ? Search : Brain}
                title={searching ? t("memory.noResults") : t("memory.none")}
                action={filtersActive ? (
                  <Pressable accessibilityRole="button" hitSlop={8} onPress={resetFilters}>
                    <AppText size={rt.scaledType.sm} style={{ color: c.ink2, fontFamily: uiFont(rt, "medium") }}>
                      {t("memory.resetFilters")}
                    </AppText>
                  </Pressable>
                ) : undefined}
              />
            )
          }
        />
      </KeyboardAvoidingView>
    </SettingsPage>
  );
}

// ---- editor ------------------------------------------------------------------------------------------------------------

export function MemoryEditorScreen() {
  useI18n();
  const { resolvedTheme: rt } = useTheme();
  const { memoryId } = useLocalSearchParams<{ memoryId: string }>();
  const projects = useProjects();
  const [content, setContent] = useState("");
  const [kind, setKind] = useState<Kind>("fact");
  const [projectId, setProjectId] = useState("");
  const [loading, setLoading] = useState(memoryId !== "new");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DisplayError>("");
  useEffect(() => {
    if (memoryId === "new") return;
    let disposed = false;
    void api
      .memories()
      .then((items) => {
        if (disposed) return;
        const memory = items.find((item) => item.id === memoryId);
        if (!memory) throw localizedError("error.memoryMissing");
        setContent(memory.content);
        setKind(memory.kind ?? "fact");
        setProjectId(memory.project_id ?? "");
      })
      .catch((reason) => {
        if (!disposed) setError(errorForDisplay(reason, "error.load"));
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [memoryId]);
  async function save() {
    if (!content.trim() || busy || loading) return;
    setBusy(true);
    setError("");
    try {
      const metadata = { kind, project_id: projectId };
      if (memoryId === "new") await api.addMemory(content.trim(), metadata);
      else await api.updateMemory(memoryId, content.trim(), metadata);
      haptics.success();
      router.back();
    } catch (reason) {
      haptics.error();
      setError(errorForDisplay(reason, "error.save"));
    } finally {
      setBusy(false);
    }
  }
  // Summaries are written by the assistant; their kind is preserved and only manual kinds are selectable.
  const kindEditable = EDITABLE_KINDS.includes(kind);
  return (
    <SettingsPage>
      <SettingsHeader title={memoryId === "new" ? t("memory.add") : t("memory.edit")} />
      {loading ? (
        <View style={[settingsStyles.content, { paddingTop: rt.space["6"] }]}>
          <SkelRows count={4} variant="doc" />
        </View>
      ) : (
        <KeyboardAwareScrollView
          bottomOffset={16}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
          contentContainerStyle={[settingsStyles.content, { gap: rt.space["4"] }]}
        >
          <Field
            label={t("common.content")}
            value={content}
            onChangeText={setContent}
            multiline
            autoFocus
            style={{ minHeight: 152 }}
          />
          {kindEditable ? (
            <View style={{ gap: rt.space["2"] }}>
              <AppText muted size={rt.scaledType.sm} style={{ fontFamily: uiFont(rt) }}>{t("memory.kind")}</AppText>
              <View style={[styles.chipWrap, { gap: rt.space["2"] }]}>
                {EDITABLE_KINDS.map((value) => (
                  <Chip key={value} label={kindLabel(value)} selected={kind === value} onPress={() => setKind(value)} />
                ))}
              </View>
            </View>
          ) : null}
          <View style={{ gap: rt.space["2"] }}>
            <AppText muted size={rt.scaledType.sm} style={{ fontFamily: uiFont(rt) }}>{t("memory.scopeLabel")}</AppText>
            <View style={[styles.chipWrap, { gap: rt.space["2"] }]}>
              <Chip label={t("memory.personal")} selected={projectId === ""} onPress={() => setProjectId("")} />
              {projects.map((project) => (
                <Chip key={project.id} label={project.name} selected={projectId === project.id} onPress={() => setProjectId(project.id)} />
              ))}
            </View>
          </View>
          {error ? <ErrorBanner message={errorText(error)} /> : null}
          <Button
            busy={busy}
            disabled={!content.trim()}
            onPress={() => void save()}
          >
            {t("common.save")}</Button>
        </KeyboardAwareScrollView>
      )}
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  toggleCard: { flexDirection: "row", alignItems: "center" },
  search: { flexDirection: "row", alignItems: "center", borderWidth: StyleSheet.hairlineWidth },
  searchInput: { flex: 1, paddingVertical: 0 },
  chip: { borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center" },
  chipRow: { alignItems: "center" },
  chipWrap: { flexDirection: "row", flexWrap: "wrap" },
  reset: { alignSelf: "flex-end", minHeight: 28, justifyContent: "center" },
  row: { flexDirection: "row", alignItems: "flex-start" },
  rowMain: { flex: 1 },
  meta: { flexDirection: "row", alignItems: "center" },
  pill: { height: 20, justifyContent: "center" },
  inline: { flexDirection: "row", alignItems: "center", alignSelf: "flex-start" },
  quote: { borderLeftWidth: 2 },
  menuButton: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  separator: { position: "absolute", bottom: 0, height: StyleSheet.hairlineWidth },
});

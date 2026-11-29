import { errorForDisplay, errorText, type DisplayError } from "../lib/errors";
import { t, useI18n } from "../lib/i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Alert,
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
  type ScrollViewProps,
} from "react-native";
import Animated, { LinearTransition, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import {
  ChevronDown,
  ChevronRight,
  Folder,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  SquarePen,
  Trash2,
} from "lucide-react-native";
import { router, useIsFocused } from "expo-router";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { api, getAPIBaseURL } from "../lib/api";
import { haptics } from "../lib/haptics";
import { useReducedMotion } from "../lib/reducedMotion";
import { sessionActivity } from "../lib/sessionList";
import { isLiveRunStatus } from "../../../shared/conversation/events";
import { useChatSpeech } from "../hooks/useChatSpeech";
import type { Project, Session } from "../lib/types";
import { useApp, useTheme } from "../providers/AppProvider";
import { Sheet } from "../ui/Sheet";
import { MenuTrigger } from "../ui/MenuTrigger";
import {
  ActionIcon,
  AppText,
  Button,
  Field,
  PageHeader,
  screenStyles,
  usePageContentStyle,
} from "../components/ScreenChrome";
import { EmptyState, ErrorBanner, LoadingDots, SessionWave, SkelRows, bezier, uiFont } from "../ui/Primitives";
import { Composer, type ComposerSubmission } from "../components/Composer";
import { SessionSearch, sessionDate } from "../components/SessionSearch";

const tabular = ["tabular-nums" as const];

export function ProjectsScreen() {
  useI18n();
  const { invalidateLists, invalidateVersion } = useApp();
  const { resolvedTheme: theme } = useTheme();
  const c = theme.colors;
  const contentStyle = usePageContentStyle();
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<DisplayError>("");
  const [creating, setCreating] = useState(false);
  const refresh = useCallback(() => {
    setLoading(true);
    void api
      .projects()
      .then((value) => { setProjects(value); setError(""); })
      .catch((reason) => setError(errorForDisplay(reason, "error.load")))
      .finally(() => setLoading(false));
  }, []);
  useEffect(refresh, [refresh, invalidateVersion]);
  return (
    <View style={[screenStyles.fill, { backgroundColor: c.canvas }]}>
      <PageHeader
        title={t("project.title")}
        right={<ActionIcon icon={Plus} label={t("project.create")} onPress={() => setCreating(true)} />}
      />
      {error ? (
        <View style={[contentStyle, { paddingTop: 0, paddingBottom: 0, gap: 0 }]}>
          <ErrorBanner message={errorText(error)} onRetry={refresh} retryLabel={t("common.retry")} />
        </View>
      ) : null}
      {loading && !projects.length ? (
        <SkelRows count={4} style={contentStyle} />
      ) : (
        <FlatList
          data={projects}
          keyExtractor={(item) => item.id}
          contentContainerStyle={contentStyle}
          renderItem={({ item }) => (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={item.name}
              onPress={() => { void haptics.select(); router.push(`/projects/${item.id}`); }}
              style={({ pressed }) => [
                styles.projectRow,
                {
                  borderBottomColor: c.line,
                  gap: theme.space["3"],
                  paddingVertical: theme.space["3"],
                  backgroundColor: pressed ? c.hover : undefined,
                  borderRadius: theme.radius.md,
                },
              ]}
            >
              <View style={[styles.folderIcon, { backgroundColor: c.sunken, borderRadius: theme.radius.lg }]}>
                <Folder size={20} color={c.ink2} strokeWidth={1.6} />
              </View>
              <View style={{ flex: 1, gap: 2 }}>
                <AppText size={theme.scaledType.ui + 2} weight="medium" numberOfLines={1} style={{ fontFamily: uiFont(theme, "medium") }}>
                  {item.name}
                </AppText>
                <AppText muted size={theme.scaledType.xs} style={{ fontFamily: uiFont(theme), fontVariant: tabular }}>
                  {t("chat.count", { count: item.session_count ?? 0 })}
                </AppText>
              </View>
              <ChevronRight size={16} color={c.subtle} />
            </Pressable>
          )}
          ListEmptyComponent={error ? undefined : <EmptyState icon={Folder} title={t("project.none")} />}
          refreshing={loading}
          onRefresh={refresh}
        />
      )}
      <ProjectEditor
        visible={creating}
        onClose={() => setCreating(false)}
        onSaved={(project) => {
          setCreating(false);
          invalidateLists();
          router.push(`/projects/${project.id}`);
        }}
      />
    </View>
  );
}

export function ProjectScreen({ projectId }: { projectId: string }) {
  useI18n();
  const { user, models, preferences, invalidateLists, invalidateVersion } = useApp();
  const { resolvedTheme: theme } = useTheme();
  const c = theme.colors;
  const reduced = useReducedMotion();
  const focused = useIsFocused();
  const { height } = useWindowDimensions();
  const compact = height < 500;
  const contentStyle = usePageContentStyle({ horizontal: theme.space["5"], top: 0, bottom: 30, gap: 0 });
  const list = useRef<FlatList<Session>>(null);
  const [project, setProject] = useState<Project | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [cursor, setCursor] = useState<string | undefined>();
  const [loading, setLoading] = useState(true);
  const [paging, setPaging] = useState(false);
  const [error, setError] = useState<DisplayError>("");
  const [editing, setEditing] = useState(false);
  const [search, setSearch] = useState(false);
  const [modelId, setModelId] = useState("");
  const [effort, setEffort] = useState("");
  const [computer, setComputer] = useState(true);
  const ready = project?.id === projectId;
  const draftKey = `project-${projectId}`;
  const { dictation } = useChatSpeech(
    user ? JSON.stringify([getAPIBaseURL(), user.id]) : "", "", draftKey, focused && !loading,
  );
  const [memoryChoice, setMemoryChoice] = useState({ projectId, enabled: true });
  const memoryEnabled = memoryChoice.projectId === projectId ? memoryChoice.enabled : true;
  useEffect(() => {
    setMemoryChoice((current) => current.projectId === projectId ? current : { projectId, enabled: true });
  }, [projectId]);
  useEffect(() => {
    const model = models.find((item) => item.is_default) ?? models[0];
    if (!modelId && model) {
      setModelId(model.id);
      setEffort(model.default_effort);
    }
  }, [models, modelId]);
  const refresh = useCallback(() => {
    setLoading(true);
    void Promise.all([
      api.project(projectId),
      api.sessionsPage({ project_id: projectId, limit: 40 }),
    ])
      .then(([value, page]) => {
        setProject(value);
        setSessions(page.items ?? []);
        setCursor(page.next_cursor);
        setError("");
      })
      .catch((reason) => setError(errorForDisplay(reason, "error.load")))
      .finally(() => setLoading(false));
  }, [projectId]);
  useEffect(refresh, [refresh, invalidateVersion]);
  async function more() {
    if (!cursor || paging) return;
    setPaging(true);
    try {
      const page = await api.sessionsPage({ project_id: projectId, cursor, limit: 40 });
      setSessions((current) => [
        ...current,
        ...page.items.filter((item) => !current.some((existing) => existing.id === item.id)),
      ]);
      setCursor(page.next_cursor);
    } catch (reason) {
      setError(errorForDisplay(reason, "error.load"));
    } finally {
      setPaging(false);
    }
  }
  async function submit({ text, options }: ComposerSubmission) {
    const session = await api.createSession(modelId, effort, projectId, computer, memoryEnabled);
    setMemoryChoice({ projectId, enabled: true });
    try {
      await api.startRun(session.id, text, options);
    } finally {
      invalidateLists();
      router.push(`/c/${session.id}`);
    }
  }
  function remove() {
    if (!project) return;
    Alert.alert(t("project.deleteConfirm"), project.name, [
      { text: t("common.cancel"), style: "cancel" },
      {
        text: t("common.delete"),
        style: "destructive",
        onPress: () =>
          void api
            .deleteProject(project.id)
            .then(() => {
              invalidateLists();
              router.replace("/projects");
            })
            .catch((reason) => setError(errorForDisplay(reason, "error.delete"))),
      },
    ]);
  }
  /** The project's composer is the list header, so "new chat" brings it back into view. */
  function newChat() {
    void haptics.tap();
    list.current?.scrollToOffset({ offset: 0, animated: !reduced });
  }
  const header = (
    <View style={[styles.projectHeader, { paddingTop: compact ? theme.space["2"] : theme.space["5"] }]}>
      <View style={[styles.projectName, { gap: theme.space["3"], marginBottom: compact ? theme.space["3"] : theme.space["4"] }]}>
        <Folder size={26} color={c.ink} strokeWidth={1.6} />
        <AppText
          size={theme.scaledType.prose + 8}
          weight="semibold"
          numberOfLines={2}
          style={{ flex: 1, letterSpacing: -0.4, fontFamily: uiFont(theme, "semibold") }}
        >
          {project?.name}
        </AppText>
      </View>
      {project?.instructions ? (
        <InstructionsDisclosure text={project.instructions} onEdit={() => setEditing(true)} />
      ) : null}
      <Composer
        draftKey={draftKey}
        dictation={dictation}
        models={models}
        modelId={modelId}
        effort={effort}
        onModel={(id) => {
          setModelId(id);
          setEffort(models.find((item) => item.id === id)?.default_effort ?? "");
        }}
        onEffort={setEffort}
        computerEnabled={computer}
        onComputer={setComputer}
        memoryEnabled={memoryEnabled}
        memoryGloballyEnabled={preferences?.memory_enabled ?? true}
        memoryFixed={false}
        onMemory={(enabled) => setMemoryChoice({ projectId, enabled })}
        onStop={() => undefined}
        onSubmit={submit}
      />
      <View style={[styles.sessionHeading, { paddingTop: theme.space["6"], paddingBottom: theme.space["1"] }]}>
        <View style={styles.headingTitle}>
          <AppText size={theme.scaledType.ui + 1} weight="medium" style={{ fontFamily: uiFont(theme, "medium") }}>
            {t("chat.chats")}
          </AppText>
          <AppText muted size={theme.scaledType.sm} style={{ fontFamily: uiFont(theme), fontVariant: tabular }}>
            {project?.session_count ?? sessions.length}
          </AppText>
        </View>
        <View style={styles.headingActions}>
          <ActionIcon icon={SquarePen} size={19} label={t("project.newChat")} onPress={newChat} />
          <ActionIcon icon={Search} size={19} label={t("project.searchChats")} onPress={() => setSearch(true)} />
        </View>
      </View>
    </View>
  );
  return (
    <View style={[screenStyles.fill, { backgroundColor: c.canvas }]}>
      <PageHeader
        title={project?.name ?? t("project.title")}
        right={
          <MenuTrigger
            label={t("project.options")}
            items={[
              { key: "rename", title: t("project.settings"), icon: Pencil, onPress: () => setEditing(true) },
              { key: "delete", title: t("project.delete"), icon: Trash2, danger: true, separatorBefore: true, onPress: remove },
            ]}
          >
            <View style={styles.menuHit}>
              <MoreHorizontal size={21} color={c.ink} />
            </View>
          </MenuTrigger>
        }
      />
      {error ? (
        <View style={[contentStyle, { paddingTop: 0, paddingBottom: 0, gap: 0 }]}>
          <ErrorBanner message={errorText(error)} onRetry={refresh} retryLabel={t("common.retry")} />
        </View>
      ) : null}
      {loading && !ready ? (
        <SkelRows count={3} style={[contentStyle, { paddingTop: theme.space["5"] }]} />
      ) : (
        <FlatList
          ref={list}
          data={sessions}
          keyExtractor={(item) => item.id}
          ListHeaderComponent={header}
          contentContainerStyle={contentStyle}
          renderScrollComponent={projectScrollComponent}
          removeClippedSubviews={false}
          keyboardShouldPersistTaps="handled"
          renderItem={({ item }) => <SessionRow session={item} />}
          ListEmptyComponent={error ? undefined : <EmptyState icon={Folder} title={t("chat.none")} />}
          onEndReached={() => void more()}
          onEndReachedThreshold={0.4}
          ListFooterComponent={
            paging ? <View style={[styles.footer, { paddingVertical: theme.space["4"] }]}><LoadingDots /></View> : undefined
          }
        />
      )}
      <ProjectEditor
        visible={editing}
        project={project ?? undefined}
        onClose={() => setEditing(false)}
        onSaved={(value) => {
          setProject(value);
          setEditing(false);
          invalidateLists();
        }}
      />
      <SessionSearch
        visible={search}
        projectId={projectId}
        onClose={() => setSearch(false)}
        onSelect={(item) => router.push(`/c/${item.id}`)}
      />
    </View>
  );
}

function SessionRow({ session }: { session: Session }) {
  const { resolvedTheme: theme } = useTheme();
  const c = theme.colors;
  const live = isLiveRunStatus(session.run_status);
  const activity = sessionActivity(session);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={session.title || t("chat.new")}
      onPress={() => { void haptics.select(); router.push(`/c/${session.id}`); }}
      style={({ pressed }) => [
        styles.sessionRow,
        {
          borderBottomColor: c.line,
          gap: theme.space["3"],
          paddingVertical: theme.space["3"],
          backgroundColor: pressed ? c.hover : undefined,
          borderRadius: theme.radius.md,
        },
      ]}
    >
      <View style={{ flex: 1, gap: 3 }}>
        <AppText size={theme.scaledType.ui + 1} numberOfLines={2} style={{ fontFamily: uiFont(theme) }}>
          {session.title || t("chat.new")}
        </AppText>
        {live && activity ? (
          <View style={styles.activity}>
            <SessionWave color={c.accent} size={12} />
            <AppText size={theme.scaledType.xs} style={{ color: c.accent, fontFamily: uiFont(theme, "medium") }}>
              {activity.label}
            </AppText>
          </View>
        ) : (
          <AppText muted size={theme.scaledType.xs} style={{ fontFamily: uiFont(theme), fontVariant: tabular }}>
            {sessionDate(session.updated_at)}
          </AppText>
        )}
      </View>
      <ChevronRight size={16} color={c.subtle} />
    </Pressable>
  );
}

/** Instructions collapsed to two lines; the header toggles the full text and a pencil jumps straight to editing. */
function InstructionsDisclosure({ text, onEdit }: { text: string; onEdit: () => void }) {
  useI18n();
  const { resolvedTheme: theme } = useTheme();
  const c = theme.colors;
  const reduced = useReducedMotion();
  const [open, setOpen] = useState(false);
  const turn = useSharedValue(0);
  useEffect(() => {
    turn.value = reduced ? (open ? 1 : 0) : withTiming(open ? 1 : 0, { duration: theme.motion.base, easing: bezier(theme.motion.easeOut) });
  }, [open, reduced, theme.motion.base, theme.motion.easeOut, turn]);
  const chevron = useAnimatedStyle(() => ({ transform: [{ rotate: `${turn.value * 180}deg` }] }));
  return (
    <Animated.View
      layout={reduced ? undefined : LinearTransition.duration(theme.motion.base)}
      style={[styles.instructions, {
        backgroundColor: c.sunken,
        borderRadius: theme.radius.lg,
        marginBottom: theme.space["3"],
        paddingLeft: theme.space["3"],
      }]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("project.instructions")}
        accessibilityState={{ expanded: open }}
        onPress={() => { void haptics.select(); setOpen((value) => !value); }}
        style={[styles.instructionsMain, { paddingVertical: theme.space["2"], gap: theme.space["1"] }]}
      >
        <View style={styles.instructionsHead}>
          <AppText muted size={theme.scaledType.xs} weight="medium" style={{ fontFamily: uiFont(theme, "medium"), flex: 1 }}>
            {t("project.instructions")}
          </AppText>
          <Animated.View style={chevron}>
            <ChevronDown size={14} color={c.muted} />
          </Animated.View>
        </View>
        <AppText size={theme.scaledType.sm + 1} numberOfLines={open ? undefined : 2} style={{ color: c.ink2, fontFamily: uiFont(theme) }}>
          {text}
        </AppText>
      </Pressable>
      <ActionIcon icon={Pencil} size={16} label={t("project.settings")} color={c.muted} onPress={onEdit} />
    </Animated.View>
  );
}

function projectScrollComponent(props: ScrollViewProps) {
  return <KeyboardAwareScrollView {...props} bottomOffset={16} keyboardDismissMode="interactive" />;
}

function ProjectEditor({
  visible,
  project,
  onClose,
  onSaved,
}: {
  visible: boolean;
  project?: Project;
  onClose: () => void;
  onSaved: (project: Project) => void;
}) {
  useI18n();
  const { resolvedTheme: theme } = useTheme();
  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DisplayError>("");
  useEffect(() => {
    if (visible) {
      setName(project?.name ?? "");
      setInstructions(project?.instructions ?? "");
      setError("");
    }
  }, [visible, project?.id]);
  async function save() {
    if (!name.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      onSaved(await api.saveProject({ id: project?.id, name: name.trim(), instructions }));
      void haptics.success();
    } catch (reason) {
      setError(errorForDisplay(reason, "error.save"));
      void haptics.error();
    } finally {
      setBusy(false);
    }
  }
  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      title={project ? t("project.settings") : t("project.create")}
      height={460}
    >
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={[styles.editorBody, { padding: theme.space["5"], gap: theme.space["2"] }]}>
        <Field label={t("common.name")} value={name} onChangeText={setName} autoFocus />
        <Field label={t("project.instructions")} value={instructions} onChangeText={setInstructions} multiline />
        {error ? <ErrorBanner message={errorText(error)} /> : null}
        <Button disabled={!name.trim() || busy} onPress={() => void save()}>
          {busy ? <LoadingDots color={theme.colors.canvas} size={5} /> : t("common.save")}
        </Button>
      </ScrollView>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  editorBody: { width: "100%", maxWidth: 680, alignSelf: "center" },
  projectRow: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 68,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  folderIcon: { width: 40, height: 40, alignItems: "center", justifyContent: "center" },
  projectHeader: {},
  projectName: { flexDirection: "row", alignItems: "center" },
  sessionHeading: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  headingTitle: { flexDirection: "row", alignItems: "baseline", gap: 8 },
  headingActions: { flexDirection: "row", alignItems: "center" },
  sessionRow: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 60,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  activity: { flexDirection: "row", alignItems: "center", gap: 6 },
  instructions: { flexDirection: "row", alignItems: "flex-start" },
  instructionsMain: { flex: 1, minHeight: 44 },
  instructionsHead: { flexDirection: "row", alignItems: "center" },
  menuHit: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  footer: { alignItems: "center" },
});

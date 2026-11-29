import { errorForDisplay, errorText, type DisplayError } from "../lib/errors";
import { t, useI18n } from "../lib/i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, RefreshControl, ScrollView, StyleSheet, View } from "react-native";
import Animated, {
  FadeIn,
  LinearTransition,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { ChevronRight, Cpu } from "lucide-react-native";
import { contextLabel } from "../../../shared/conversation/models";
import { haptics } from "../lib/haptics";
import { useReducedMotion } from "../lib/reducedMotion";
import type { Model } from "../lib/types";
import { useApp, useTheme } from "../providers/AppProvider";
import { ModelIcon } from "../components/ModelIcon";
import {
  SettingsHeader,
  SettingsPage,
  settingsStyles,
} from "../components/SettingsChrome";
import { EmptyState, ErrorBanner, SavedChip, SkelRows } from "../ui/Primitives";
import {
  SText,
  SettingsButton,
  SettingsGroup,
  SettingsSection,
} from "./SettingsScreen";

type Provider = { id: string; name: string; models: Model[] };

function Pill({
  label,
  accent = false,
  mono = false,
}: {
  label: string;
  accent?: boolean;
  mono?: boolean;
}) {
  const { resolvedTheme: rt } = useTheme();
  return (
    <View
      style={[
        styles.pill,
        {
          borderRadius: rt.radius.sm,
          paddingHorizontal: rt.space["2"],
          backgroundColor: accent ? rt.colors.accentSoft : rt.colors.hover,
        },
      ]}
    >
      <SText
        size="xs"
        weight={accent ? "medium" : "regular"}
        mono={mono}
        tone={accent ? "ink" : "ink2"}
        style={accent ? { color: rt.colors.accent } : undefined}
      >
        {label}
      </SText>
    </View>
  );
}

function ModelRow({
  model,
  isDefault,
  busy,
  canSet,
  savedMounted,
  savedVisible,
  last,
  onSetDefault,
}: {
  model: Model;
  isDefault: boolean;
  busy: boolean;
  canSet: boolean;
  savedMounted: boolean;
  savedVisible: boolean;
  last: boolean;
  onSetDefault: () => void;
}) {
  const { resolvedTheme: rt } = useTheme();
  return (
    <View
      style={[
        styles.modelRow,
        {
          gap: rt.space["3"],
          paddingHorizontal: rt.space["4"],
          paddingVertical: rt.space["3"],
          minHeight: rt.scaledControl.rowLg,
        },
        !last && {
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: rt.colors.line,
        },
      ]}
    >
      <View style={[styles.modelText, { gap: rt.space["1"] }]}>
        <SText size="body" weight="medium" numberOfLines={2}>
          {model.name}
        </SText>
        <SText
          mono
          size="xs"
          tone="muted"
          numberOfLines={1}
          ellipsizeMode="middle"
        >
          {model.model}
        </SText>
        <View style={[styles.pills, { gap: rt.space["1"], marginTop: rt.space["1"] }]}>
          {model.supports_vision ? <Pill label={t("settings.modelVision")} /> : null}
          {model.supports_tools ? <Pill label={t("settings.modelTools")} /> : null}
          {model.supports_image_generation ? (
            <Pill label={t("settings.modelImage")} />
          ) : null}
          {model.context_window > 0 ? (
            <Pill mono label={contextLabel(model.context_window)} />
          ) : null}
        </View>
      </View>
      <View style={[styles.modelAction, { gap: rt.space["1"] }]}>
        {isDefault ? (
          <Pill accent label={t("settings.modelDefault")} />
        ) : (
          <SettingsButton
            label={t("settings.setDefault")}
            disabled={!canSet || busy}
            onPress={onSetDefault}
          />
        )}
        {savedMounted ? <SavedChip visible={savedVisible} label={t("settings.saved")} /> : null}
      </View>
    </View>
  );
}

function ProviderCard({
  provider,
  expanded,
  onToggle,
  currentId,
  pendingId,
  saved,
  canSet,
  onSetDefault,
}: {
  provider: Provider;
  expanded: boolean;
  onToggle: () => void;
  currentId?: string;
  pendingId: string;
  saved: { id: string; visible: boolean };
  canSet: boolean;
  onSetDefault: (id: string) => void;
}) {
  const { resolvedTheme: rt } = useTheme();
  const reduced = useReducedMotion();
  const turn = useSharedValue(expanded ? 1 : 0);
  useEffect(() => {
    turn.value = reduced
      ? expanded
        ? 1
        : 0
      : withTiming(expanded ? 1 : 0, { duration: rt.motion.base });
  }, [expanded, reduced, turn, rt.motion.base]);
  const chevron = useAnimatedStyle(() => ({
    transform: [{ rotate: `${turn.value * 90}deg` }],
  }));
  const count = t("settings.modelsAvailable", { count: provider.models.length });
  return (
    <Animated.View layout={reduced ? undefined : LinearTransition.duration(rt.motion.base)}>
      <SettingsGroup>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${provider.name}, ${count}`}
        accessibilityState={{ expanded }}
        onPress={() => {
          void haptics.select();
          onToggle();
        }}
        style={({ pressed }) => [
          styles.providerHead,
          {
            gap: rt.space["3"],
            paddingHorizontal: rt.space["4"],
            paddingVertical: rt.space["3"],
            minHeight: rt.scaledControl.rowLg,
          },
          pressed && { backgroundColor: rt.colors.hover },
        ]}
      >
        <View
          style={[
            styles.logo,
            {
              borderRadius: rt.radius.md,
              backgroundColor: rt.colors.hover,
            },
          ]}
        >
          <ModelIcon model={provider.models[0]} size={18} />
        </View>
        <View style={[styles.modelText, { gap: 2 }]}>
          <SText size="body" weight="medium" numberOfLines={1}>
            {provider.name}
          </SText>
          <SText size="sm" tone="muted">
            {count}
          </SText>
        </View>
        <Animated.View style={chevron}>
          <ChevronRight size={16} color={rt.colors.subtle} />
        </Animated.View>
      </Pressable>
      {expanded ? (
        <Animated.View
          entering={reduced ? undefined : FadeIn.duration(rt.motion.base)}
          style={{
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: rt.colors.line,
          }}
        >
          {provider.models.map((model, position) => (
            <ModelRow
              key={model.id}
              model={model}
              isDefault={model.id === currentId}
              busy={Boolean(pendingId)}
              canSet={canSet}
              savedMounted={saved.id === model.id}
              savedVisible={saved.id === model.id && saved.visible}
              last={position === provider.models.length - 1}
              onSetDefault={() => onSetDefault(model.id)}
            />
          ))}
        </Animated.View>
      ) : null}
    </SettingsGroup>
    </Animated.View>
  );
}

export function ModelsScreen() {
  useI18n();
  const { resolvedTheme: rt } = useTheme();
  const { models, preferences, preferredModel, selectPreferredModel, refreshCatalog } =
    useApp();
  const [phase, setPhase] = useState<"loading" | "ready" | "failed">(
    models.length ? "ready" : "loading",
  );
  const [refreshing, setRefreshing] = useState(false);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [pendingId, setPendingId] = useState("");
  const [saved, setSaved] = useState<{ id: string; visible: boolean }>({ id: "", visible: false });
  const [error, setError] = useState<DisplayError>("");
  const savedHideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savedClearTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (savedHideTimer.current) clearTimeout(savedHideTimer.current);
      if (savedClearTimer.current) clearTimeout(savedClearTimer.current);
    },
    [],
  );

  const load = useCallback(async () => {
    try {
      await refreshCatalog();
      setPhase("ready");
    } catch {
      setPhase("failed");
    }
  }, [refreshCatalog]);
  useEffect(() => {
    void load();
  }, [load]);

  const providers = useMemo(() => {
    const groups = new Map<string, Provider>();
    for (const model of models) {
      if ((model.kind ?? "chat") !== "chat" || !model.enabled) continue;
      const entry = groups.get(model.provider_id) ?? {
        id: model.provider_id,
        name: model.provider_name || model.provider_id,
        models: [],
      };
      entry.models.push(model);
      groups.set(model.provider_id, entry);
    }
    return [...groups.values()];
  }, [models]);

  const setDefault = useCallback(
    async (id: string) => {
      if (pendingId) return;
      setPendingId(id);
      setError("");
      try {
        await selectPreferredModel(id);
        void haptics.success();
        if (savedHideTimer.current) clearTimeout(savedHideTimer.current);
        if (savedClearTimer.current) clearTimeout(savedClearTimer.current);
        setSaved({ id, visible: true });
        savedHideTimer.current = setTimeout(() => setSaved((prev) => (prev.id === id ? { id, visible: false } : prev)), 1500);
        savedClearTimer.current = setTimeout(() => setSaved((prev) => (prev.id === id ? { id: "", visible: false } : prev)), 1500 + rt.motion.slow + 120);
      } catch (reason) {
        void haptics.error();
        setError(errorForDisplay(reason, "error.save"));
      } finally {
        setPendingId("");
      }
    },
    [pendingId, selectPreferredModel],
  );

  const refresh = useCallback(async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }, [load]);

  return (
    <SettingsPage>
      <SettingsHeader title={t("settings.models")} />
      <ScrollView
        contentContainerStyle={settingsStyles.content}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void refresh()}
            tintColor={rt.colors.muted}
            colors={[rt.colors.muted]}
            progressBackgroundColor={rt.colors.raised}
          />
        }
      >
        {phase === "failed" ? (
          <ErrorBanner
            message={t("settings.modelsLoadFailed")}
            retryLabel={t("common.retry")}
            onRetry={() => void load()}
            style={{ marginBottom: rt.space["4"] }}
          />
        ) : null}
        {error ? (
          <ErrorBanner
            message={errorText(error)}
            style={{ marginBottom: rt.space["4"] }}
          />
        ) : null}
        <SettingsSection
          title={t("settings.providers")}
          note={t("settings.modelsNote")}
          style={{ marginTop: 0 }}
        >
          {providers.length ? (
            <View style={{ gap: rt.space["3"] }}>
              {providers.map((provider) => (
                <ProviderCard
                  key={provider.id}
                  provider={provider}
                  expanded={open[provider.id] ?? providers.length === 1}
                  onToggle={() =>
                    setOpen((current) => ({
                      ...current,
                      [provider.id]: !(current[provider.id] ?? providers.length === 1),
                    }))
                  }
                  currentId={preferredModel?.id}
                  pendingId={pendingId}
                  saved={saved}
                  canSet={Boolean(preferences)}
                  onSetDefault={(id) => void setDefault(id)}
                />
              ))}
            </View>
          ) : phase === "loading" ? (
            <SettingsGroup style={{ padding: rt.space["4"] }}>
              <SkelRows count={3} variant="list" />
            </SettingsGroup>
          ) : phase === "ready" ? (
            <EmptyState
              icon={Cpu}
              title={t("settings.modelsEmpty")}
              subtitle={t("settings.modelsEmptyHint")}
            />
          ) : null}
        </SettingsSection>
      </ScrollView>
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  providerHead: { flexDirection: "row", alignItems: "center" },
  logo: {
    width: 32,
    height: 32,
    alignItems: "center",
    justifyContent: "center",
  },
  modelRow: { flexDirection: "row", alignItems: "flex-start" },
  modelText: { flex: 1 },
  modelAction: { alignItems: "flex-end" },
  pills: { flexDirection: "row", flexWrap: "wrap", alignItems: "center" },
  pill: { minHeight: 20, justifyContent: "center" },
});

import { AudioPlayer, Picker, Text, View, cleanup, effect, openUrl, signal, untracked } from "nsh";
import { Button as BaseButton, Slider } from "nsh/base";
import { t } from "nsh/i18n";
import {
  Badge,
  Button,
  EmptyState,
  Icon,
  IconButton,
  InputField,
  SelectControl,
  SkeletonRow,
  SwitchControl,
} from "../../ui";
import { transport } from "../../lib/state";
import {
  AsyncView,
  Banner,
  Hint,
  Pad,
  Row,
  Section,
  attempt,
  createLoader,
  errorText,
  notify,
} from "../settings/kit";
import type { SearchEngine, SearchSettingsDto, SearchTestResult, SpeechSettingsDto } from "./api";
import { ADMIN_PREFIX, adminProviders, adminSettings, type AdminLayout } from "./common";

const MAX_SPEECH_CHARS = 2000;
const ENGINES = [
  {
    id: "exa",
    title: "Exa",
    baseUrl: "https://api.exa.ai",
    docs: "https://exa.ai/docs/reference/search",
    description: "admin.searchDescExa",
  },
  {
    id: "brave",
    title: "Brave Search",
    baseUrl: "https://api.search.brave.com/res/v1",
    docs: "https://api-dashboard.search.brave.com/documentation/quickstart",
    description: "admin.searchDescBrave",
  },
  {
    id: "searxng",
    title: "SearXNG",
    baseUrl: "",
    docs: "https://docs.searxng.org/dev/search_api.html",
    description: "admin.searchDescSearxng",
  },
] as const;

function httpUrl(address: string): URL | null {
  try {
    const url = new URL(address);
    return ["http:", "https:"].includes(url.protocol) && url.hostname && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

export function SearchAdmin(props: AdminLayout) {
  const loader = createLoader((signal) => transport.get<SearchSettingsDto>(`${ADMIN_PREFIX}/search`, signal));
  const draft = signal<SearchSettingsDto | null>(null);
  const apiKey = signal("");
  const reveal = signal(false);
  const removeKey = signal(false);
  const timeout = signal("");
  const saving = signal(false);
  const testing = signal(false);
  const error = signal<string | null>(null);
  const testQuery = signal("");
  const result = signal<SearchTestResult | null>(null);
  let operation: AbortController | undefined;
  cleanup(() => operation?.abort());
  effect(() => {
    const current = loader.data();
    if (!current) return;
    draft.set(current);
    timeout.set(String(current.timeout_seconds));
    apiKey.set("");
    reveal.set(false);
    removeKey.set(false);
  });

  const change = (patch: Partial<SearchSettingsDto>) => {
    if (draft()) draft.set({ ...draft()!, ...patch });
  };
  const busy = () => saving() || testing();
  const current = () => ENGINES.find((entry) => entry.id === draft()?.provider) ?? ENGINES[0];
  const retained = () =>
    Boolean(loader.data()?.has_api_key && loader.data()?.provider === draft()?.provider && !removeKey());
  const valid = () =>
    Boolean(
      draft() &&
        httpUrl(draft()!.base_url.trim()) &&
        /^\d+$/.test(timeout()) &&
        Number(timeout()) >= 3 &&
        Number(timeout()) <= 60,
    );
  const payload = () => {
    const { has_api_key: _, ...value } = draft()!;
    return {
      ...value,
      base_url: value.base_url.trim(),
      timeout_seconds: Number(timeout()),
      api_key_action: apiKey().trim()
        ? "replace"
        : removeKey() && loader.data()?.provider === draft()?.provider
          ? "delete"
          : "keep",
      ...(apiKey().trim() ? { api_key: apiKey().trim() } : {}),
    };
  };
  const pickEngine = (next: SearchEngine) => {
    if (busy() || next === draft()?.provider) return;
    const target = ENGINES.find((entry) => entry.id === next)!;
    change({
      provider: next,
      base_url: loader.data()?.provider === next ? (loader.data()?.base_url ?? target.baseUrl) : target.baseUrl,
    });
    apiKey.set("");
    reveal.set(false);
    removeKey.set(false);
    result.set(null);
    error.set(null);
  };
  const save = async () => {
    if (!valid() || busy()) return;
    const controller = new AbortController();
    operation = controller;
    const saved = await attempt({ busy: saving, error }, () =>
      transport.patch<SearchSettingsDto>(`${ADMIN_PREFIX}/search`, payload(), controller.signal),
    );
    operation = undefined;
    if (saved && !controller.signal.aborted) {
      loader.set(saved);
      notify(t("admin.saved"));
    }
  };
  const test = async () => {
    if (!valid() || busy() || !testQuery().trim()) return;
    const controller = new AbortController();
    operation = controller;
    result.set(null);
    const found = await attempt({ busy: testing, error }, () =>
      transport.post<SearchTestResult>(
        `${ADMIN_PREFIX}/search/test`,
        { ...payload(), query: testQuery().trim() },
        controller.signal,
      ),
    );
    operation = undefined;
    if (found && !controller.signal.aborted) result.set(found);
  };
  const open = (url: URL) =>
    void openUrl(url.href)
      .then((outcome) => {
        if (!outcome.opened) error.set(t("updates.openFailed"));
      })
      .catch(() => error.set(t("updates.openFailed")));

  return (
    <>
      {props.heading(
        <Button
          size="sm"
          variant="primary"
          icon="check"
          label={t("common.save")}
          loadingLabel={t("common.saving")}
          loading={saving()}
          disabled={!valid() || busy()}
          onPress={() => void save()}
        />,
      )}
      {props.body(
        <>
          <Banner text={error()} />
          <AsyncView loader={loader} rows={3}>
            {() => (
              <>
                <Section
                  title={t("admin.searchProvider")}
                  description={t("admin.searchProviderHint")}
                  trailing={
                    <SwitchControl
                      checked={draft()?.enabled ?? false}
                      label={t("admin.enableWebSearch")}
                      disabled={busy()}
                      onChange={(enabled) => change({ enabled })}
                    />
                  }
                >
                  <Pad class="flex-row flex-wrap gap-3">
                    <Each of={ENGINES} key={(entry) => entry.id}>
                      {(entry) => (
                        <BaseButton
                          class={`min-w-[180px] flex-1 flex-row items-start gap-2 rounded-(--radius-md) border px-2.5 py-2 hover:bg-hover ${draft()?.provider === entry().id ? "border-accent-line bg-accent-soft" : "border-border"}`}
                          accessibilityLabel={entry().title}
                          disabled={busy()}
                          onPress={() => pickEngine(entry().id)}
                        >
                          <View class="size-8 rounded-(--radius-md) bg-sunken items-center justify-center">
                            <Text class="text-sm font-semibold text-primary">{entry().title[0]}</Text>
                          </View>
                          <View class="flex-1 min-w-0 gap-1">
                            <View class="flex-row flex-wrap items-center gap-1.5">
                              <Text class="text-xs font-semibold text-foreground">{entry().title}</Text>
                              <If when={entry().id === "searxng"}>
                                <Badge tone="accent" label={t("admin.selfHosted")} />
                              </If>
                            </View>
                            <Text class="text-[11px] text-muted-foreground">{t(entry().description)}</Text>
                          </View>
                          <If when={draft()?.provider === entry().id}>
                            <Icon name="check" size={14} tone="primary" />
                          </If>
                        </BaseButton>
                      )}
                    </Each>
                  </Pad>
                </Section>
                <Section>
                  <Pad>
                    <InputField
                      label={t("admin.serviceURL")}
                      value={draft()?.base_url ?? ""}
                      keyboardType="url"
                      autoCapitalize="none"
                      autoCorrect={false}
                      readonly={busy()}
                      placeholder={current().baseUrl || "https://search.example.com"}
                      onChange={({ value }) => change({ base_url: value })}
                      onSubmit={() => void save()}
                    />
                    <View class="flex-row flex-wrap items-end gap-2">
                      <InputField
                        class="flex-1 min-w-[175px]"
                        masked={!reveal()}
                        label={t(current().id === "searxng" ? "admin.optionalAPIKey" : "admin.apiKey")}
                        value={apiKey()}
                        autoCapitalize="none"
                        autoCorrect={false}
                        autoComplete="new-password"
                        readonly={busy()}
                        placeholder={t(retained() ? "admin.configuredKeepBlank" : "admin.enterKey")}
                        onChange={({ value }) => apiKey.set(value)}
                        onSubmit={() => void save()}
                      />
                      <IconButton
                        size="sm"
                        icon={reveal() ? "eye-off" : "eye"}
                        accessibilityLabel={t(reveal() ? "admin.hideKey" : "admin.showKey")}
                        onPress={() => reveal.set(!reveal())}
                      />
                      <If when={retained()}>
                        <IconButton
                          size="sm"
                          icon="trash"
                          accessibilityLabel={t("admin.clearSavedKey")}
                          disabled={busy()}
                          onPress={() => {
                            apiKey.set("");
                            removeKey.set(true);
                          }}
                        />
                      </If>
                    </View>
                    <Hint text={t(removeKey() ? "admin.clearKeyAfterSave" : "admin.searchKeyHint")} />
                    <InputField
                      label={t("admin.timeoutSeconds")}
                      value={timeout()}
                      keyboardType="numeric"
                      readonly={busy()}
                      onChange={({ value }) => timeout.set(value)}
                      onSubmit={() => void save()}
                    />
                    <Text class="text-xs font-medium text-foreground">{t("admin.maxResults")}</Text>
                    <View class="flex-row items-center gap-2">
                      <Slider
                        class="flex-1 min-w-0"
                        min={1}
                        max={20}
                        step={1}
                        value={draft()?.max_results ?? 5}
                        disabled={busy()}
                        accessibilityLabel={t("admin.maxResults")}
                        trackClass="h-7 justify-center"
                        indicatorClass="h-[5px] rounded-(--radius-pill) bg-active"
                        rangeClass="rounded-(--radius-pill) bg-primary"
                        thumbClass="size-3.5 rounded-(--radius-pill) bg-raised border border-line-strong shadow-sm"
                        onChange={({ value }) => {
                          if (typeof value === "number") change({ max_results: value });
                        }}
                      />
                      <Text class="w-6 text-right text-xs font-semibold text-foreground">
                        {draft()?.max_results ?? 5}
                      </Text>
                    </View>
                    <Hint text={t("admin.maxResultsHint")} />
                    <View class="items-start">
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="external-link"
                        label={`${current().title} ${t("admin.documentation")}`}
                        onPress={() => open(new URL(current().docs))}
                      />
                    </View>
                  </Pad>
                </Section>
                <Section
                  title={t("admin.testSearch")}
                  description={t("admin.testSearchWith", { name: current().title })}
                >
                  <Pad class="flex-row flex-wrap items-center gap-2">
                    <InputField
                      class="flex-1 min-w-[160px]"
                      value={testQuery()}
                      accessibilityLabel={t("admin.testSearchQuery")}
                      placeholder={t("admin.enterSearchQuery")}
                      leadingIcon="search"
                      maxLength={600}
                      readonly={busy()}
                      onChange={({ value }) => testQuery.set(value)}
                      onSubmit={() => void test()}
                    />
                    <Button
                      size="sm"
                      variant="primary"
                      icon="search"
                      label={t("admin.testSearch")}
                      loadingLabel={t("admin.testingEllipsis")}
                      loading={testing()}
                      disabled={!valid() || busy() || !testQuery().trim()}
                      onPress={() => void test()}
                    />
                  </Pad>
                  <If
                    when={testing()}
                    else={
                      <If
                        when={result()}
                        else={
                          <EmptyState
                            icon="globe"
                            title={t("admin.searchNotTested")}
                            description={t("admin.searchNotTestedHint")}
                          />
                        }
                      >
                        {(found) => (
                          <>
                            <Row
                              title={
                                found().count
                                  ? t("admin.searchResults", { count: found().count })
                                  : t("admin.noResults")
                              }
                            />
                            <Each
                              of={found().results.filter((entry) => httpUrl(entry.url))}
                              key={(entry) => entry.url}
                            >
                              {(entry) => (
                                <Row
                                  icon="globe"
                                  title={entry().title}
                                  hint={[httpUrl(entry().url)?.hostname, entry().description]
                                    .filter(Boolean)
                                    .join(" · ")}
                                  onPress={() => {
                                    const url = httpUrl(entry().url);
                                    if (url) open(url);
                                  }}
                                />
                              )}
                            </Each>
                          </>
                        )}
                      </If>
                    }
                  >
                    <Pad>
                      <SkeletonRow />
                      <SkeletonRow />
                      <SkeletonRow />
                    </Pad>
                  </If>
                </Section>
              </>
            )}
          </AsyncView>
        </>,
      )}
    </>
  );
}

type SpeechAction = "save" | "dictation" | "read_aloud";
const SPEECH_SAMPLE_BYTES = 10 * 1024 * 1024;

export function SpeechAdmin(props: AdminLayout) {
  const settings = adminSettings();
  const providers = adminProviders();
  const draft = signal<SpeechSettingsDto | null>(null);
  const maxChars = signal(String(MAX_SPEECH_CHARS));
  const sample = signal<File | null>(null);
  const picking = signal(false);
  const text = signal(t("admin.speech.sampleText"));
  const transcript = signal<string | null>(null);
  const action = signal<SpeechAction | null>(null);
  const error = signal<{ action: SpeechAction; message: string } | null>(null);
  const audio = signal<string | null>(null);
  const playing = signal(false);
  let player: AudioPlayer | undefined;
  let operation: AbortController | undefined;

  const stopPreview = () => {
    player?.dispose();
    player = undefined;
    playing.set(false);
  };
  const clearPreview = () => {
    stopPreview();
    const url = untracked(audio);
    if (url) URL.revokeObjectURL(url);
    audio.set(null);
  };
  cleanup(() => {
    operation?.abort();
    clearPreview();
  });
  effect(() => {
    const saved = settings.loader.data()?.speech_settings;
    if (!saved) return;
    draft.set(saved);
    maxChars.set(String(saved.max_text_characters ?? MAX_SPEECH_CHARS));
  });

  const change = (section: "dictation" | "read_aloud", patch: Partial<SpeechSettingsDto>, affectsTest = true) => {
    if (action() || !draft()) return;
    draft.set({ ...draft()!, ...patch });
    if (error()?.action === section || error()?.action === "save") error.set(null);
    if (affectsTest && section === "dictation") transcript.set(null);
    if (affectsTest && section === "read_aloud") clearPreview();
  };
  const usable = (id?: string | null) => providers.data()?.some((provider) => provider.id === id && provider.enabled);
  const providerItems = (selected?: string | null) => [
    { value: "", title: t("admin.chooseProvider") },
    ...(providers.data() ?? []).map((provider) => ({
      value: provider.id,
      title: provider.enabled ? provider.name : `${provider.name} (${t("common.disabled")})`,
      disabled: !provider.enabled,
    })),
    ...(selected && providers.data() && !providers.data()?.some((provider) => provider.id === selected)
      ? [{ value: selected, title: t("admin.speech.missingProvider"), disabled: true }]
      : []),
  ];
  const chars = () => Number(maxChars().trim());
  const charsValid = () => Number.isInteger(chars()) && chars() >= 1 && chars() <= MAX_SPEECH_CHARS;
  const dictReady = () => usable(draft()?.dictation_provider_id) && Boolean(draft()?.dictation_model.trim());
  const readReady = () =>
    usable(draft()?.read_aloud_provider_id) &&
    Boolean(draft()?.read_aloud_model.trim() && draft()?.read_aloud_voice.trim()) &&
    charsValid();
  const tooLong = () => charsValid() && Array.from(text().trim()).length > chars();
  const payload = (): SpeechSettingsDto | null => {
    const value = draft();
    return value
      ? {
          ...value,
          max_text_characters: chars(),
          dictation_model: value.dictation_model.trim(),
          read_aloud_model: value.read_aloud_model.trim(),
          read_aloud_voice: value.read_aloud_voice.trim(),
        }
      : null;
  };
  const canSave = () => {
    const value = payload();
    return Boolean(
      value &&
        providers.data() &&
        charsValid() &&
        (!value.dictation_enabled || dictReady()) &&
        (!value.read_aloud_enabled || readReady()) &&
        JSON.stringify(value) !== JSON.stringify(settings.loader.data()?.speech_settings),
    );
  };
  const run = async (next: SpeechAction, request: (signal: AbortSignal) => Promise<void>) => {
    if (action()) return;
    const controller = new AbortController();
    operation = controller;
    action.set(next);
    error.set(null);
    try {
      await request(controller.signal);
    } catch (reason) {
      if (!controller.signal.aborted) error.set({ action: next, message: errorText(reason) });
    } finally {
      operation = undefined;
      action.set(null);
    }
  };
  const save = () => {
    const value = payload();
    if (!value || !canSave()) return;
    void run("save", async (signal) => {
      await settings.save({ speech_settings: value }, signal);
      if (!signal.aborted) notify(t("admin.saved"));
    });
  };
  const pickSample = async () => {
    if (action() || picking()) return;
    picking.set(true);
    try {
      const [item] = await Picker.pickFiles({
        multiple: false,
        maxSize: SPEECH_SAMPLE_BYTES,
        filters: [
          { name: t("admin.speech.audioSample"), extensions: ["wav", "mp3", "mp4", "m4a", "ogg", "webm", "flac"] },
        ],
      });
      if (!item) return;
      transcript.set(null);
      sample.set(item.file);
      error.set(item.file ? null : { action: "dictation", message: t("speech.recordingTooLarge") });
    } catch (reason) {
      error.set({ action: "dictation", message: errorText(reason) });
    } finally {
      picking.set(false);
    }
  };
  const testDictation = () => {
    const file = sample();
    const value = payload();
    if (!file || !value || !dictReady() || action()) return;
    transcript.set(null);
    void run("dictation", async (signal) => {
      const form = new FormData();
      form.append("provider_id", value.dictation_provider_id!);
      form.append("model", value.dictation_model);
      form.append("file", file, file.name);
      const reply = await transport.authedFetch("POST", `${ADMIN_PREFIX}/speech/test-transcription`, { body: form, signal });
      const parsed = (await reply.json()) as { text?: string };
      if (!signal.aborted) transcript.set(parsed.text ?? "");
    });
  };
  const testSynthesis = () => {
    const value = payload();
    if (!value || !readReady() || !text().trim() || tooLong() || action()) return;
    clearPreview();
    void run("read_aloud", async (signal) => {
      const reply = await transport.authedFetch("POST", `${ADMIN_PREFIX}/speech/test-synthesis`, {
        body: JSON.stringify({
          provider_id: value.read_aloud_provider_id,
          model: value.read_aloud_model,
          voice: value.read_aloud_voice,
          output_format: value.read_aloud_format,
          max_text_characters: value.max_text_characters,
          text: text().trim(),
        }),
        headers: { "Content-Type": "application/json" },
        accept: "audio/mpeg, audio/wav, audio/*",
        signal,
      });
      const bytes = await reply.arrayBuffer();
      if (!signal.aborted)
        audio.set(
          URL.createObjectURL(
            new Blob([bytes], {
              type:
                reply.headers.get("content-type") || (value.read_aloud_format === "wav" ? "audio/wav" : "audio/mpeg"),
            }),
          ),
        );
    });
  };
  const play = async () => {
    if (player) {
      stopPreview();
      return;
    }
    const url = audio();
    if (!url) return;
    const failed = () => {
      stopPreview();
      error.set({ action: "read_aloud", message: t("admin.speech.previewFailed") });
    };
    let sound: AudioPlayer | undefined;
    try {
      sound = new AudioPlayer(url);
      player = sound;
      playing.set(true);
      sound.on("end", () => {
        if (player === sound) stopPreview();
      });
      sound.on("error", () => {
        if (player === sound) failed();
      });
      await sound.play();
    } catch {
      if (audio() === url && player === sound) failed();
    }
  };

  return (
    <>
      {props.heading(
        <Button
          size="sm"
          variant="primary"
          icon="check"
          label={t("common.save")}
          loadingLabel={t("common.saving")}
          loading={action() === "save"}
          disabled={!canSave() || action() !== null}
          onPress={save}
        />,
      )}
      {props.body(
        <>
          <Banner
            text={error()?.action === "save" ? error()?.message : providers.error()}
            action={
              providers.error() ? (
                <Button size="sm" variant="ghost" label={t("common.retry")} onPress={() => void providers.reload()} />
              ) : undefined
            }
          />
          <AsyncView loader={settings.loader} rows={4}>
            {() => (
              <>
                <Section
                  title={t("admin.speech.dictation")}
                  description={t("admin.speech.dictationHint")}
                  trailing={
                    <SwitchControl
                      checked={draft()?.dictation_enabled ?? false}
                      disabled={action() !== null}
                      accessibilityLabel={t("admin.speech.enableDictation")}
                      onChange={(enabled) => change("dictation", { dictation_enabled: enabled }, false)}
                    />
                  }
                >
                  <Pad>
                    <SelectControl
                      label={t("admin.provider")}
                      value={draft()?.dictation_provider_id ?? ""}
                      disabled={action() !== null || !providers.data()}
                      items={providerItems(draft()?.dictation_provider_id)}
                      onChange={(id) => change("dictation", { dictation_provider_id: id || null })}
                    />
                    <InputField
                      label={t("admin.model")}
                      description={t("admin.speech.modelHint")}
                      value={draft()?.dictation_model ?? ""}
                      readonly={action() !== null}
                      autoCapitalize="none"
                      autoCorrect={false}
                      onChange={({ value }) => change("dictation", { dictation_model: value })}
                      onSubmit={save}
                    />
                  </Pad>
                  <Pad>
                    <View class="flex-row flex-wrap items-center gap-2">
                      <Button
                        size="sm"
                        variant="secondary"
                        icon="file"
                        label={sample()?.name ?? t("admin.speech.audioSample")}
                        disabled={action() !== null || picking()}
                        onPress={() => void pickSample()}
                      />
                      <Button
                        size="sm"
                        variant="secondary"
                        icon="mic"
                        label={t("admin.speech.testDictation")}
                        loadingLabel={t("speech.transcribing")}
                        loading={action() === "dictation"}
                        disabled={!dictReady() || !sample() || action() !== null || picking()}
                        onPress={testDictation}
                      />
                    </View>
                    <If when={transcript() !== null}>
                      <Banner tone="success" text={transcript() || t("admin.noResponse")} />
                    </If>
                    <Banner text={error()?.action === "dictation" ? error()?.message : null} />
                  </Pad>
                </Section>
                <Section
                  title={t("admin.speech.readAloud")}
                  description={t("admin.speech.readAloudHint")}
                  trailing={
                    <SwitchControl
                      checked={draft()?.read_aloud_enabled ?? false}
                      disabled={action() !== null}
                      accessibilityLabel={t("admin.speech.enableReadAloud")}
                      onChange={(enabled) => change("read_aloud", { read_aloud_enabled: enabled }, false)}
                    />
                  }
                >
                  <Pad>
                    <SelectControl
                      label={t("admin.provider")}
                      value={draft()?.read_aloud_provider_id ?? ""}
                      disabled={action() !== null || !providers.data()}
                      items={providerItems(draft()?.read_aloud_provider_id)}
                      onChange={(id) => change("read_aloud", { read_aloud_provider_id: id || null })}
                    />
                    <InputField
                      label={t("admin.model")}
                      description={t("admin.speech.modelHint")}
                      value={draft()?.read_aloud_model ?? ""}
                      readonly={action() !== null}
                      autoCapitalize="none"
                      autoCorrect={false}
                      onChange={({ value }) => change("read_aloud", { read_aloud_model: value })}
                      onSubmit={save}
                    />
                    <InputField
                      label={t("admin.speech.voice")}
                      description={t("admin.speech.voiceHint")}
                      value={draft()?.read_aloud_voice ?? ""}
                      readonly={action() !== null}
                      autoCapitalize="none"
                      autoCorrect={false}
                      onChange={({ value }) => change("read_aloud", { read_aloud_voice: value })}
                      onSubmit={save}
                    />
                    <SelectControl
                      label={t("admin.speech.outputFormat")}
                      value={draft()?.read_aloud_format ?? "mp3"}
                      disabled={action() !== null}
                      items={[
                        { value: "mp3", title: "MP3" },
                        { value: "wav", title: "WAV" },
                      ]}
                      onChange={(value) =>
                        change("read_aloud", { read_aloud_format: value === "wav" ? "wav" : "mp3" })
                      }
                    />
                    <InputField
                      label={t("admin.speech.maxTextCharacters")}
                      description={t("admin.speech.maxTextCharactersHint", { max: MAX_SPEECH_CHARS })}
                      value={maxChars()}
                      readonly={action() !== null}
                      keyboardType="numeric"
                      error={
                        !charsValid() ? t("error.server.speech_synthesis_limit_invalid", { max: MAX_SPEECH_CHARS }) : undefined
                      }
                      onChange={({ value }) => {
                        maxChars.set(value);
                        clearPreview();
                      }}
                      onSubmit={save}
                    />
                  </Pad>
                  <Pad>
                    <InputField
                      multiline
                      label={t("admin.speech.testText")}
                      value={text()}
                      readonly={action() !== null}
                      inputClass="min-h-[56px]"
                      error={tooLong() ? t("admin.speech.sampleTooLong", { max: chars() }) : undefined}
                      onChange={({ value }) => {
                        text.set(value);
                        clearPreview();
                      }}
                    />
                    <View class="flex-row flex-wrap gap-2">
                      <Button
                        size="sm"
                        variant="secondary"
                        icon="volume"
                        label={t("admin.speech.testReadAloud")}
                        loadingLabel={t("admin.testingEllipsis")}
                        loading={action() === "read_aloud"}
                        disabled={!readReady() || !text().trim() || tooLong() || action() !== null}
                        onPress={testSynthesis}
                      />
                      <If when={audio()}>
                        <Button
                          size="sm"
                          variant="secondary"
                          icon={playing() ? "stop" : "play"}
                          label={t(playing() ? "common.stop" : "pages.settings.playSample")}
                          onPress={() => void play()}
                        />
                      </If>
                    </View>
                    <Banner text={error()?.action === "read_aloud" ? error()?.message : null} />
                  </Pad>
                </Section>
              </>
            )}
          </AsyncView>
        </>,
      )}
    </>
  );
}

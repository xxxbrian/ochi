import { Scroll, Text, View, effect, keyboardFrame, openUrl, platform, safeArea, signal, token, windowSize } from "nsh";
import { Button as Pressable, Input } from "nsh/base";
import { t } from "nsh/i18n";
import { OchiInfo } from "ochi/core";
import { isNativeMobile } from "../lib/displayPreferences";
import { legacyPalette, uiFont } from "../theme/looks";
import {
  activeLook,
  preLoginLanguage,
  authLoading,
  loginWithPassword,
  serverOrigin,
  setPreLoginLocale,
  setServerOrigin,
  transport,
} from "../lib/state";
import { logFailure } from "../lib/log";
import { OchiApiError } from "../lib/transport";
import { androidReleaseDownloadUrl, downloadSameOriginUrl } from "../lib/transfer";
import {
  Button,
  Card,
  Icon,
  OchiDialog,
  SkeletonRow,
  LoadingDots,
} from "../ui";

const DEFAULT_NATIVE_ORIGIN = "https://ochi.bojin.co";

export interface AndroidClientRelease {
  version_name: string;
  version_code: number;
  size_bytes: number;
  sha256: string;
  published_at?: string;
  download_url: string;
  release_notes?: string;
}

export interface ClientReleasesPayload {
  android?: AndroidClientRelease | null;
  ios?: { url: string } | null;
  ios_url?: string | null;
}

/** Validates an entered server origin (allows HTTP and HTTPS; rejects paths/credentials/query). */
function validateOriginInput(raw: string): { ok: true; origin: string; isHttp: boolean } | { ok: false; key: "error.serverAddress" | "error.serverProtocol" | "error.serverRoot" } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, key: "error.serverAddress" };
  }
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  const parsed = URL.parse(withScheme);
  if (!parsed) {
    return { ok: false, key: "error.serverAddress" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, key: "error.serverProtocol" };
  }
  if (
    parsed.username ||
    parsed.password ||
    (parsed.pathname && parsed.pathname !== "/") ||
    parsed.search ||
    parsed.hash
  ) {
    return { ok: false, key: "error.serverRoot" };
  }
  return {
    ok: true,
    origin: parsed.origin,
    isHttp: parsed.protocol === "http:",
  };
}

export interface ClientDownloadsDialogProps {
  open: boolean;
  onClose: () => void;
}

/**
 * Compact Client Downloads dialog shared by LoginPage and the account menu.
 * Renders filled Apple & Android brand silhouettes and live release metadata
 * fetched from `GET /api/v1/client-releases`.
 */
export function ClientDownloadsDialog(props: ClientDownloadsDialogProps) {
  const loading = signal(false);
  const releases = signal<ClientReleasesPayload | null>(null);
  const errorMsg = signal<string | null>(null);
  const downloadError = signal<string | null>(null);
  let loadSeq = 0;

  const loadReleases = async () => {
    const seq = ++loadSeq;
    loading.set(true);
    errorMsg.set(null);
    downloadError.set(null);
    releases.set(null);
    try {
      const data = await transport.get<ClientReleasesPayload>("/api/v1/client-releases");
      if (seq !== loadSeq) return;
      releases.set(data ?? {});
    } catch (reason) {
      if (seq !== loadSeq) return;
      logFailure("Loading client downloads")(reason);
      releases.set(null);
      errorMsg.set(t("error.loadTemporary"));
    } finally {
      if (seq === loadSeq) loading.set(false);
    }
  };

  effect(() => {
    if (props.open) {
      void loadReleases();
    }
  });

  const androidRelease = () => releases()?.android ?? null;
  const androidUrl = () => androidReleaseDownloadUrl(androidRelease());
  const iosUrl = () => {
    const raw = releases()?.ios?.url ?? releases()?.ios_url ?? "";
    return raw ? OchiInfo.publicWebUrl(raw) : null;
  };
  const stacked = () => windowSize().width <= 480;

  const openAndroidApk = async () => {
    const rel = androidRelease();
    const target = androidUrl();
    if (!rel || !target) return;
    downloadError.set(null);
    try {
      await downloadSameOriginUrl(target, `Ochi-${rel.version_name}.apk`);
    } catch {
      downloadError.set(t("error.download"));
    }
  };

  const openIosLink = async () => {
    const url = iosUrl();
    if (!url) return;
    downloadError.set(null);
    try {
      const { opened } = await openUrl(url);
      if (!opened) downloadError.set(t("updates.openFailed"));
    } catch {
      downloadError.set(t("updates.openFailed"));
    }
  };

  return (
    <OchiDialog
      open={props.open}
      title={t("updates.downloads.title")}
      description={t("updates.downloads.description")}
      maxWidth={640}
      onClose={props.onClose}
      footer={
        <Button variant="secondary" label={t("common.close")} onPress={props.onClose} />
      }
    >
      <View class="gap-3 py-1">
        <If when={loading()}>
          <View class="gap-3">
            <SkeletonRow avatar lines={2} />
            <SkeletonRow avatar lines={2} />
          </View>
        </If>

        <If when={!loading() && errorMsg()}>
          {(err) => (
            <View class="items-start gap-3 py-1" role="alert">
              <Text class="text-[13px] text-destructive">{err()}</Text>
              <Button
                size="sm"
                variant="secondary"
                icon="refresh"
                label={t("common.retry")}
                onPress={() => void loadReleases()}
              />
            </View>
          )}
        </If>

        <If when={!loading() && !errorMsg() && releases() !== null}>
          <View class={stacked() ? "flex-col gap-3" : "flex-row gap-3"}>
            <Card variant="sunken" padding="md" class={stacked() ? "gap-3 items-start" : "flex-1 min-w-0 gap-3 items-start"}>
              <Icon name="brand-android" size={28} tone="foreground" />
              <Text class="text-[15px] font-semibold text-foreground">Android</Text>
              <If
                when={androidRelease() && androidUrl() ? androidRelease() : null}
                else={
                  <Text class="text-xs text-muted-foreground leading-[18px]">
                    {t("updates.downloads.androidUnavailable")}
                  </Text>
                }
              >
                {(rel) => (
                  <>
                    <Text class="text-xs text-muted-foreground leading-[18px]">
                      {`${rel().version_name} (${rel().version_code}) · ${OchiInfo.formatBytes(rel().size_bytes)}`}
                    </Text>
                    <Button
                      size="md"
                      variant="primary"
                      icon="download"
                      label={t("updates.downloads.android")}
                      onPress={() => void openAndroidApk()}
                    />
                    <If when={rel().release_notes}>
                      {(notes) => (
                        <Text class="text-xs text-ink-2 leading-[19px]">
                          {notes()}
                        </Text>
                      )}
                    </If>
                  </>
                )}
              </If>
            </Card>

            <Card variant="sunken" padding="md" class={stacked() ? "gap-3 items-start" : "flex-1 min-w-0 gap-3 items-start"}>
              <Icon name="brand-apple" size={28} tone="foreground" />
              <Text class="text-[15px] font-semibold text-foreground">iOS</Text>
              <If
                when={iosUrl()}
                else={
                  <Text class="text-xs text-muted-foreground leading-[18px]">
                    {t("updates.downloads.iosUnavailable")}
                  </Text>
                }
              >
                <Text class="text-xs text-muted-foreground leading-[18px]">
                  {t("updates.downloads.iosDescription")}
                </Text>
                <Button
                  size="md"
                  variant="primary"
                  icon="external-link"
                  label={t("updates.downloads.ios")}
                  onPress={() => void openIosLink()}
                />
              </If>
            </Card>
          </View>

          <If when={downloadError()}>
            {(err) => (
              <Text class="text-xs text-destructive" role="alert">
                {err()}
              </Text>
            )}
          </If>
        </If>
      </View>
    </OchiDialog>
  );
}

export interface LoginPageProps {
  onSignedIn?: () => void;
}

const LANGUAGE_CHOICES = [
  { tag: null, labelKey: "settings.languageSystem" },
  { tag: "zh-CN", labelKey: "settings.languageSimplified" },
  { tag: "zh-TW", labelKey: "settings.languageTraditional" },
  { tag: "en", labelKey: "settings.languageEnglish" },
] as const;

interface LoginFieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit?: () => void;
  kind: "username" | "password" | "server";
}

function LoginField(props: LoginFieldProps) {
  const palette = () => legacyPalette(activeLook());
  const compactWeb = () => !isNativeMobile && windowSize().width <= 760;
  return (
    <View style={{ gap: isNativeMobile ? 6 : 8 * palette().flags.density, marginBottom: isNativeMobile ? 12 : 0 }}>
      <Text class={isNativeMobile ? "text-muted-foreground" : "text-foreground"} style={{
        fontSize: isNativeMobile ? 13 : palette().type.ui,
        lineHeight: isNativeMobile ? 18.9 : 20,
        fontWeight: isNativeMobile ? 400 : 500,
        fontFamily: uiFont(activeLook(), isNativeMobile ? "regular" : "medium"),
      }}>{props.label}</Text>
      <Input
        accessibilityLabel={props.label}
        class="w-full min-w-0 text-foreground bg-field"
        value={props.value}
        autoFocus={!isNativeMobile && props.kind === "username"}
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete={props.kind === "password" ? "current-password" : props.kind === "username" ? "username" : "off"}
        ios={{ textContentType: props.kind === "password" ? "password" : props.kind === "server" ? "URL" : "username" }}
        keyboardType={props.kind === "server" ? "url" : "default"}
        masked={props.kind === "password"}
        returnKeyType={props.kind === "password" ? "go" : "next"}
        placeholder={props.kind === "server" ? "https://your-server.com" : undefined}
        submitBehavior="submit"
        readonly={authLoading()}
        style={{
          height: isNativeMobile ? 48 : compactWeb() ? 44 : 38 * palette().flags.density,
          paddingHorizontal: isNativeMobile ? 12 : (activeLook() === "mono" ? 11.04 : 12),
          borderWidth: isNativeMobile ? 0.5 : 1,
          borderColor: token("border"),
          borderRadius: palette().radius.md,
          fontFamily: uiFont(activeLook()),
          fontSize: isNativeMobile ? 16 : compactWeb() ? palette().type.prose : palette().type.ui,
          lineHeight: isNativeMobile ? 22 : 20,
          placeholderColor: token("subtle"),
        }}
        focusStyle={isNativeMobile ? undefined : { borderColor: token("line-strong"), boxShadow: `0 0 0 2px ${token("hover")}` }}
        onChange={({ value }) => props.onChange(value)}
        onSubmit={props.onSubmit}
      />
    </View>
  );
}

export function LoginPage(props: LoginPageProps) {
  const browser = platform.os === "web";
  const initialOrigin = serverOrigin();
  const origin = signal(!initialOrigin || initialOrigin === "http://localhost:8080" ? DEFAULT_NATIVE_ORIGIN : initialOrigin);
  const serverOpen = signal(!browser && origin() !== DEFAULT_NATIVE_ORIGIN);
  const username = signal("");
  const password = signal("");
  const error = signal<string | null>(null);
  const downloads = signal(false);
  const compactNative = () => windowSize().height < 500;
  const palette = () => legacyPalette(activeLook());

  const change = (field: typeof username) => (value: string) => {
    field.set(value);
    error.set(null);
  };
  const disabled = () => authLoading() || !username().trim() || !password() || (!browser && !origin().trim());
  const handleSubmit = async () => {
    if (disabled()) return;
    error.set(null);
    if (!browser) {
      const checked = validateOriginInput(origin());
      if (!checked.ok) {
        error.set(t(checked.key));
        return;
      }
      setServerOrigin(checked.origin);
    }
    try {
      const me = await loginWithPassword(username().trim(), password());
      if (me) props.onSignedIn?.();
      else error.set(t("error.login"));
    } catch (reason) {
      if (reason instanceof OchiApiError) {
        error.set(reason.status === 401 || reason.code === "invalid_credentials" ? t("error.credentials") : reason.message || t("error.login"));
      } else {
        error.set(t("error.connect"));
      }
    }
  };

  const usernameField = () => <LoginField label={t("auth.username")} kind="username" value={username()} onChange={change(username)} onSubmit={handleSubmit} />;
  const passwordField = () => <LoginField label={t("auth.password")} kind="password" value={password()} onChange={change(password)} onSubmit={handleSubmit} />;
  const serverField = () => (
    <View>
      <LoginField label={t("auth.serverAddress")} kind="server" value={origin()} onChange={change(origin)} />
      <Text class="text-xs text-muted-foreground">{t("auth.httpNotice")}</Text>
      <If when={origin().trim() !== DEFAULT_NATIVE_ORIGIN}>
        <Pressable class="self-center min-h-11 justify-center" onPress={() => {
          change(origin)(DEFAULT_NATIVE_ORIGIN);
          serverOpen.set(false);
        }}>
          <Text class="text-[13px] text-muted-foreground">{t("auth.defaultServer")}</Text>
        </Pressable>
      </If>
    </View>
  );
  const serverToggle = () => <Pressable
    class="self-center flex-row items-center gap-[5px] py-[18px]"
    accessibilityState={{ expanded: serverOpen() }}
    onPress={() => serverOpen.update((open) => !open)}
  >
    <Text class="text-[13px] text-muted-foreground">{t("auth.selfHosted")}</Text>
    <Icon name={serverOpen() ? "chevron-up" : "chevron-down"} size={14} tone="muted" />
  </Pressable>;
  const errorMessage = () => <If when={error()}>
    {(message) => <Text role="alert" class="text-xs text-destructive" style={{ lineHeight: 20 }}>{message()}</Text>}
  </If>;
  const submit = () => <Pressable
    class="w-full flex-row items-center justify-center gap-1.5 bg-primary"
    accessibilityLabel={t("auth.signIn")}
    disabled={disabled()}
    disabledStyle={{ opacity: isNativeMobile ? 0.4 : 0.45 }}
    style={{
      height: isNativeMobile ? 44 : 38 * palette().flags.density,
      borderRadius: isNativeMobile ? palette().radius.xl : palette().radius.md,
      marginTop: isNativeMobile ? 0 : 4 * palette().flags.density,
    }}
    onPress={() => void handleSubmit()}
  >
    <If when={isNativeMobile && authLoading()} else={
      <>
        <Text class="font-medium text-primary-foreground" style={{ fontSize: isNativeMobile ? 15 : palette().type.ui }}>
          {authLoading() ? t("auth.signingIn") : t("auth.signIn")}
        </Text>
        <If when={!isNativeMobile}><Icon name="arrow-right" size={18} tone="primaryForeground" /></If>
      </>
    }><LoadingDots size={5} /></If>
  </Pressable>;

  if (isNativeMobile) return (
    <Scroll class="flex-1 bg-background" keyboardDismissMode="interactive" keyboardShouldPersistTaps="handled"
      contentStyle={{
        flexGrow: 1, alignItems: "center", justifyContent: "center",
        paddingTop: safeArea().top + (compactNative() ? 20 : 70),
        paddingBottom: Math.max(safeArea().bottom + 24, platform.os === "ios" ? keyboardFrame().height + 16 : 0),
        paddingLeft: safeArea().left + 28, paddingRight: safeArea().right + 28,
      }}>
      <View class="w-full max-w-[380px]">
        <Text class="text-foreground" role="header" style={{
          fontSize: 38, lineHeight: 55.1, fontWeight: 500, letterSpacing: -1.2,
          fontFamily: uiFont(activeLook(), "medium"),
          marginBottom: compactNative() ? palette().space["4"] : palette().space["8"] + 7,
        }}>{OchiInfo.appName()}</Text>
        {usernameField()}
        {passwordField()}
        {errorMessage()}
        {submit()}
        {serverToggle()}
        <If when={serverOpen()}>{serverField()}</If>
        <View class="flex-row flex-wrap justify-center mt-2 gap-1" role="radiogroup" accessibilityLabel={t("settings.language")}>
          {LANGUAGE_CHOICES.map((choice) => <Pressable
            class="min-h-11 px-[9px] justify-center aria-selected:bg-hover rounded-(--radius-lg)"
            role="radio"
            selected={preLoginLanguage() === choice.tag}
            accessibilityState={{ checked: preLoginLanguage() === choice.tag }}
            disabled={authLoading()}
            onPress={() => {
              setPreLoginLocale(choice.tag);
              error.set(null);
            }}
          ><Text class={preLoginLanguage() === choice.tag ? "text-xs text-foreground" : "text-xs text-muted-foreground"}>{t(choice.labelKey)}</Text></Pressable>)}
        </View>
      </View>
    </Scroll>
  );

  return (
    <Scroll class="flex-1 bg-background" web={{ element: "main" }} contentClass="grow items-center justify-center px-6 py-8">
      <View class="w-full max-w-[360px]" style={{ gap: 16 * palette().flags.density }}>
        <Text role="header" accessibilityLevel={1} class="text-center font-semibold text-foreground" style={{
          fontSize: 32, lineHeight: 40, letterSpacing: -1.28, marginBottom: 16 * palette().flags.density,
        }}>{OchiInfo.appName()}</Text>
        {usernameField()}
        {passwordField()}
        {errorMessage()}
        {submit()}
        <Pressable class="flex-row self-center items-center justify-center gap-2 px-2 rounded-(--radius-md) hover:bg-hover"
          style={{ height: palette().control.row }} onPress={() => downloads.set(true)}>
          <Icon name="download" size={16} tone="ink2" />
          <Text class="font-medium text-ink-2" style={{ fontSize: palette().type.ui }}>{t("updates.downloads.title")}</Text>
        </Pressable>
        <If when={!browser}>
          {serverToggle()}
          <If when={serverOpen()}>{serverField()}</If>
        </If>
      </View>
      <ClientDownloadsDialog open={downloads()} onClose={() => downloads.set(false)} />
    </Scroll>
  );
}

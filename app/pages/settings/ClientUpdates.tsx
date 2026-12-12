import { Text, View, cleanup, effect, openUrl, platform, signal, untracked } from "nsh";
import { Progress } from "nsh/base";
import { t } from "nsh/i18n";
import { OchiInfo } from "ochi/core";
import { Button } from "../../ui";
import { transport } from "../../lib/state";
import type { ClientReleasesDto } from "./api";
import {
  androidUpdateCatalog, androidUpdateInProgress, androidUpdateStatus, availableAndroidUpdate,
  cancelAndroidUpdate, checkAndroidClientUpdates, clearAndroidUpdate, downloadAndroidUpdate,
  installAndroidUpdate, observeAndroidClientUpdates, openAndroidInstallPermission,
  syncAndroidUpdateStatus, type AndroidUpdateError,
} from "./androidClientUpdates";
import { Banner, Hint, Pad, Row, Section, createLoader } from "./kit";

const updateErrors = {
  check: "updates.checkFailed",
  download: "updates.downloadFailed",
  integrity: "updates.integrityFailed",
  package: "updates.packageFailed",
  permission: "updates.permissionFailed",
  install: "updates.installFailed",
} as const satisfies Record<AndroidUpdateError, string>;

function AndroidClientUpdates() {
  const actionPending = signal(false);
  const status = androidUpdateStatus;
  const catalog = androidUpdateCatalog;
  const busy = () => androidUpdateInProgress(status());
  const disabled = () => catalog().checking || busy() || actionPending();
  const percentage = () => status().total ? Math.min(100, Math.floor(100 * status().received / status().total)) : 0;
  const error = (): AndroidUpdateError | null => {
    const nativeError = status().error;
    return nativeError === "retired" ? "download" : catalog().error ?? nativeError;
  };
  const errorText = () => {
    const code = error();
    return code ? t(updateErrors[code]) : null;
  };

  observeAndroidClientUpdates();
  void checkAndroidClientUpdates(true);
  effect(() => {
    if (!busy() && !actionPending()) return;
    const interval = setInterval(syncAndroidUpdateStatus, 200);
    cleanup(() => clearInterval(interval));
    untracked(syncAndroidUpdateStatus);
  });

  const runAction = async (action: () => Promise<void>) => {
    if (disabled()) return;
    actionPending.set(true);
    try { await action(); }
    finally { actionPending.set(false); }
  };

  return (
    <>
      <Section>
        <If when={catalog().installed}>
          {(version) => <Row title={t("updates.current")} detail={`${version().versionName} (${version().versionCode})`} />}
        </If>
        <Row icon="refresh" title={t("updates.check")} detail={catalog().checking ? t("updates.checking") : undefined}
          disabled={disabled()} onPress={() => void checkAndroidClientUpdates(true)} />
      </Section>
      <Banner text={errorText()} />
      <If when={availableAndroidUpdate()} else={<If when={catalog().checked}><Hint text={t(catalog().release ? "updates.upToDate" : "updates.notPublished")} /></If>}>
        {(update) => (
          <Section>
            <Pad>
              <View class="gap-1">
                <Text class="font-semibold text-foreground">{t("updates.available", { version: update().version_name })}</Text>
                <Hint text={OchiInfo.formatBytes(update().size_bytes)} />
              </View>
              <If when={update().release_notes.trim()}><Hint text={update().release_notes} /></If>
              <If when={status().phase === "downloading"}>
                <Hint text={t("updates.downloading", { progress: percentage() })} />
                <Progress value={percentage()} accessibilityLabel={t("updates.download")}
                  trackClass="h-1 rounded-full bg-hover" indicatorClass="h-full rounded-full bg-foreground" />
              </If>
              <If when={status().phase === "verifying"}>
                <Hint text={t("updates.verifying")} />
              </If>
              <If when={status().phase === "downloading" || status().phase === "verifying" || status().phase === "cancelling"}>
                <Button variant="secondary" label={t("common.cancel")} disabled={status().phase === "cancelling"} onPress={cancelAndroidUpdate} />
              </If>
              <If when={status().phase === "permission"}>
                <Hint text={t("updates.permissionHint")} />
                <Button label={t("updates.allowSource")} disabled={disabled()} onPress={() => void runAction(openAndroidInstallPermission)} />
                <Button variant="secondary" label={t("updates.retryInstall")} disabled={disabled()} onPress={() => void runAction(installAndroidUpdate)} />
              </If>
              <If when={status().phase === "ready"}>
                <Hint text={t("updates.readyHint")} />
                <Button label={t("updates.install")} disabled={disabled()} onPress={() => void runAction(installAndroidUpdate)} />
              </If>
              <If when={status().phase === "idle"}>
                <Button icon="download" label={t(error() && error() !== "check" ? "common.retry" : "updates.download")}
                  disabled={disabled()} onPress={downloadAndroidUpdate} />
              </If>
            </Pad>
            <If when={status().staged && !busy()}>
              <Row icon="trash" title={t("updates.clearDownload")} disabled={disabled()} onPress={clearAndroidUpdate} />
            </If>
          </Section>
        )}
      </If>
    </>
  );
}

/** Native Settings exposes the release catalog and the platform's update action. */
export function ClientUpdates() {
  if (platform.os === "android") return <AndroidClientUpdates />;
  const loader = createLoader(async (signal) => {
    const response = await fetch(transport.url("/api/v1/client-releases"), { signal, credentials: "omit", redirect: "error" });
    if (!response.ok) throw new Error(t("updates.checkFailed"));
    return await response.json() as ClientReleasesDto;
  });
  const error = signal<string | null>(null);
  const opening = signal(false);
  const iosLink = () => {
    const url = loader.data()?.ios?.url;
    return url?.startsWith("https://") ? OchiInfo.publicWebUrl(url) : null;
  };
  const reload = () => {
    if (loader.loading() || opening()) return;
    error.set(null);
    void loader.reload();
  };
  const open = async (url: string | null) => {
    if (opening() || loader.loading()) return;
    error.set(null);
    opening.set(true);
    try {
      if (!url || !(await openUrl(url)).opened) error.set(t("updates.openFailed"));
    } catch {
      error.set(t("updates.openFailed"));
    } finally {
      opening.set(false);
    }
  };

  return (
    <>
      <Section>
        <Row icon="refresh" title={t("updates.check")}
          detail={loader.loading() ? t("updates.checking") : undefined}
          disabled={loader.loading() || opening()} onPress={reload} />
      </Section>
      <Banner text={error() ?? loader.error()} />
      <If when={iosLink()} else={<If when={loader.data()}><Hint text={t("updates.iosUnavailable")} /></If>}>
        {(url) => <Section><Row icon="external-link" title={t("updates.openIOS")} hint={t("updates.iosHint")}
          disabled={loader.loading() || opening()} onPress={() => void open(url())} /></Section>}
      </If>
    </>
  );
}

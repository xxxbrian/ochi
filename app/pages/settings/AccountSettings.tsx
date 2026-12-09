import { Text, View, signal } from "nsh";
import { AlertDialog, Button as BaseButton } from "nsh/base";
import { t } from "nsh/i18n";
import { activeLook, logout, sessionUser } from "../../lib/state";
import { legacyPalette } from "../../theme/looks";
import { Badge, Button, ConfirmDialog, Icon } from "../../ui";
import { Banner, Row, Section, errorText, nativeSettingsSpace, nativeSettingsText } from "./kit";

export function AccountIdentity(props: { compact?: boolean; native?: boolean }) {
  const name = () => sessionUser()?.display_name || sessionUser()?.username || "Ochi";
  const role = () => t(sessionUser()?.role === "admin" ? "nav.sidebar.role.admin" : "nav.sidebar.role.user");
  const palette = () => legacyPalette(activeLook());
  return (
    <View class={`flex-row items-center ${props.compact ? "gap-2.5" : "gap-3.5"}`} style={props.native ? {
      minHeight: 96,
      gap: nativeSettingsSpace("4"),
      padding: nativeSettingsSpace("5"),
    } : undefined}>
      <View class={`items-center justify-center rounded-(--radius-pill) ${props.native ? "bg-hover" : "bg-accent-soft border border-accent-line"} ${props.compact ? "size-[30px]" : props.native ? "size-[54px]" : "size-12"}`}>
        <Text class={`${props.compact ? "text-xs" : "text-[20px]"} font-semibold ${props.native ? "text-foreground" : "text-primary"}`}
          style={props.native ? nativeSettingsText(palette().type.prose * 1.5, "medium") : undefined}>
          {Array.from(name().trim())[0]?.toLocaleUpperCase() ?? "O"}
        </Text>
      </View>
      <View class="flex-1 min-w-0 gap-0.5" style={props.native ? { gap: nativeSettingsSpace("1") } : undefined}>
        <Text class={`${props.compact ? "text-[13px]" : "text-[15px]"} text-foreground font-medium truncate`}
          style={props.native ? nativeSettingsText(palette().type.prose, "medium") : undefined}>{name()}</Text>
        <View class="flex-row flex-wrap gap-2 items-center">
          <Text class="text-xs text-muted-foreground truncate" style={props.native ? nativeSettingsText(palette().type.ui) : undefined}>
            {props.compact ? role() : `@${sessionUser()?.username ?? ""}`}
          </Text>
          <If when={!props.compact && !props.native}><Badge tone="accent" label={role()} /></If>
        </View>
      </View>
      <If when={props.native}><Icon name="circle-user-round" tone="muted" size={22} strokeWidth={1.6} /></If>
    </View>
  );
}

export function SignOutAction(props: { native?: boolean }) {
  const confirming = signal(false);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const signOut = async () => {
    if (busy()) return;
    busy.set(true);
    error.set(null);
    try { await logout(); }
    catch (reason) { error.set(errorText(reason)); }
    finally { busy.set(false); confirming.set(false); }
  };
  const requestSignOut = async () => {
    if (confirming() || busy()) return;
    if (!props.native) return confirming.set(true);
    confirming.set(true);
    try {
      const result = await AlertDialog.show({
        title: t("auth.signOutConfirm"),
        actions: [
          { id: "cancel", label: t("common.cancel"), role: "cancel" },
          { id: "logout", label: t("auth.signOut"), role: "destructive" },
        ],
      });
      if (result.action === "logout") await signOut();
    } catch (reason) { error.set(errorText(reason)); }
    finally { confirming.set(false); }
  };
  return (
    <>
      <Banner text={error()} />
      {props.native ? (
        <BaseButton class="self-center min-h-11 flex-row items-center px-4 gap-2 rounded-(--radius-md) active:bg-hover"
          accessibilityLabel={t("auth.signOut")} disabled={busy() || confirming()} onPress={() => void requestSignOut()}>
          <Icon name="log-out" size={17} tone="muted" />
          <Text class="text-muted-foreground" style={nativeSettingsText(legacyPalette(activeLook()).type.ui)}>
            {t("auth.signOut")}
          </Text>
        </BaseButton>
      ) : (
        <Row title={t("auth.signOut")} hint={t("settings.signOutHint")}
          trailing={<Button variant="secondary" icon="log-out" size="sm" label={t("auth.signOut")} loading={busy()} onPress={() => void requestSignOut()} />} />
      )}
      {props.native ? null : <ConfirmDialog
        open={confirming()}
        destructive
        loading={busy()}
        title={t("auth.signOutConfirm")}
        description={t("settings.signOutHint")}
        confirmLabel={t("auth.signOut")}
        cancelLabel={t("common.cancel")}
        onConfirm={() => void signOut()}
        onClose={() => { if (!busy()) confirming.set(false); }}
      />}
    </>
  );
}

export function AccountSettings() {
  return (
    <>
      <Section title={t("settings.profile")}><View class="p-4"><AccountIdentity /></View></Section>
      <Section title={t("settings.sessionSection")}><SignOutAction /></Section>
    </>
  );
}

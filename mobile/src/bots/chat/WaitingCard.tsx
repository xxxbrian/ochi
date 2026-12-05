import { memo, useMemo, useState } from "react";
import { Pressable, StyleSheet, TextInput, View } from "react-native";
import { Check, Clock, MessageSquare, MonitorPlay, RotateCcw, ShieldCheck, X } from "lucide-react-native";
import type { RunDecision, RunStatus, WaitingInput } from "../../../../shared/contracts";
import { localizeApproval, parseApproval, type ApprovalField } from "../../../../shared/botMessages";
import { decisionReceipt, waitingAction } from "../../../../shared/botDecisions";
import { errorForDisplay, type DisplayError } from "../../lib/errors";
import { getLocale, t, useI18n } from "../../lib/i18n";
import { haptics } from "../../lib/haptics";
import { uiFont, useTokens } from "../../ui/Primitives";
import { AppText, ErrorNotice } from "../../components/ScreenChrome";
import { BotAvatar, type BotLike } from "../BotAvatar";
import { cardStyle, PillButton, Reveal } from "./chrome";
import { recordAnswer, runDecisions, useDecisionVersion } from "./decisions";

export type CardBot = BotLike & { name: string };

/** Expiry time; a later day carries its date ("Dec 7, 7:12 AM") so a 24-hour expiry never reads as already past. */
function clock(value?: string) {
  const time = Date.parse(value ?? "");
  if (!Number.isFinite(time)) return "";
  const date = new Date(time);
  const today = new Date().toDateString() === date.toDateString();
  return new Intl.DateTimeFormat(getLocale(), today
    ? { hour: "numeric", minute: "2-digit" }
    : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(date);
}

/**
 * The settled waits of a run as one-line receipts, oldest first (spec §5). They come from the
 * server's record of the run (`recorded`, from its message, snapshot or group entry), plus an answer
 * sent here until the server reports it. They do not depend on the process visibility policy.
 */
export const DecisionReceipts = memo(function DecisionReceipts({ runId, recorded, bot }: {
  runId?: string;
  /** Server-recorded decisions of this run, from each source that reports them. */
  recorded?: readonly (readonly RunDecision[] | undefined)[];
  bot?: CardBot;
}) {
  useI18n();
  useDecisionVersion();
  const decisions = runDecisions(runId, ...(recorded ?? []));
  if (!decisions.length) return null;
  const locale = getLocale();
  return (
    <>
      {decisions.map((decision, index) => (
        <SettledReceipt key={decision.id ? `${decision.id}:${index}` : index} bot={bot} outcome={decision.outcome}
          text={decisionReceipt(decision, t, locale)} />
      ))}
    </>
  );
});

/** Whether a run has any settled wait to show (server record or an answer sent here). */
export function hasDecisions(runId: string | undefined, ...recorded: (readonly RunDecision[] | undefined)[]) {
  return runDecisions(runId, ...recorded).length > 0;
}

/**
 * The live waiting / approval card shared by Bot, group and ordinary Session chats (spec §5, Rakazo
 * 19). It shows while `waiting` is the run's current wait and hides as soon as this checkpoint has
 * a decision; the receipt is drawn by `DecisionReceipts`.
 */
export const WaitingCard = memo(function WaitingCard({ waiting, runId, status, recorded, bot, onResume, onOpenComputer }: {
  /** The run's current wait; absent once the run moved on. */
  waiting?: WaitingInput | null;
  runId?: string;
  status?: RunStatus;
  recorded?: readonly (readonly RunDecision[] | undefined)[];
  bot?: CardBot;
  onResume: (answer: string) => Promise<unknown>;
  onOpenComputer?: () => void;
}) {
  useI18n();
  useDecisionVersion();
  if (!waiting || (status !== undefined && status !== "waiting_user")) return null;
  const settled = Boolean(waiting.id) && runDecisions(runId, ...(recorded ?? [])).some((decision) => decision.id === waiting.id);
  if (settled) return null;
  return <ActiveCard waiting={waiting} runId={runId} bot={bot} onResume={onResume} onOpenComputer={onOpenComputer} />;
});

function SettledReceipt({ bot, text, outcome }: { bot?: CardBot; text: string; outcome: RunDecision["outcome"] }) {
  const theme = useTokens();
  const expired = outcome === "expired";
  const ok = !expired && outcome !== "denied" && outcome !== "stopped";
  const Icon = expired ? Clock : ok ? Check : X;
  return (
    <Reveal style={[styles.receipt, cardStyle(theme), { paddingHorizontal: theme.space["3"], gap: theme.space["2"], marginTop: theme.space["2"] }]}>
      {bot ? <BotAvatar bot={bot} size={20} page={theme.colors.bubbleInFill} /> : null}
      <Icon size={14} strokeWidth={2.2} color={expired ? theme.colors.subtle : ok ? theme.colors.ink2 : theme.colors.muted} />
      <AppText size={theme.scaledType.sm} numberOfLines={1} accessibilityLiveRegion="polite"
        style={{ color: theme.colors.muted, fontFamily: uiFont(theme), flexShrink: 1 }}>{text}</AppText>
    </Reveal>
  );
}

function ActiveCard({ waiting, runId, bot, onResume, onOpenComputer }: {
  waiting: WaitingInput;
  runId?: string;
  bot?: CardBot;
  onResume: (answer: string) => Promise<unknown>;
  onOpenComputer?: () => void;
}) {
  const theme = useTokens();
  const { colors, space } = theme;
  const [pending, setPending] = useState("");
  const [answer, setAnswer] = useState("");
  const [rawOpen, setRawOpen] = useState(false);
  const [error, setError] = useState<DisplayError>("");
  const kind = waiting.kind ?? "question";
  const locale = getLocale();
  const request = useMemo(() => kind === "approval" || kind === "uncertain" ? localizeApproval(parseApproval(waiting.question), t, locale) : null, [kind, waiting.question, locale]);
  const action = useMemo(() => waitingAction(waiting, t, locale), [waiting, locale]);
  const name = bot?.name ?? "";
  async function resume(value: string) {
    if (!value.trim() || pending) return;
    void (value === "deny" || value === "stop" ? haptics.warning() : haptics.confirm());
    setPending(value);
    setError("");
    try {
      await onResume(value);
      if (runId) recordAnswer(runId, waiting, value);
    } catch (reason) {
      setError(errorForDisplay(reason, "error.send"));
      void haptics.error();
    } finally {
      setPending("");
    }
  }
  const busy = Boolean(pending);
  const title = kind === "approval" && request
    ? name ? t("bot.wantsTo", { name, action: action.phrase }) : t("bot.checkAction")
    : kind === "uncertain"
      ? name ? t(action.label ? "bot.uncertainActionTitle" : "bot.uncertainTitle", { name, action: action.label }) : t("bot.checkAction")
      : kind === "computer_permission"
        ? name ? t("bot.permissionTitle", { name }) : t("permission.useComputer")
        : name ? t("bot.questionTitle", { name }) : t("status.waitingReply");
  const HeaderIcon = kind === "computer_permission" ? ShieldCheck : MessageSquare;
  const expires = clock(waiting.expires_at);
  return (
    <Reveal style={[styles.card, cardStyle(theme), { padding: space["4"] - 2, gap: space["3"] - 2, marginTop: space["2"] }]}>
      <View style={[styles.row, { gap: space["2"] }]}>
        {bot ? <BotAvatar bot={bot} size={20} waiting page={colors.bubbleInFill} />
          : <HeaderIcon size={16} strokeWidth={2} color={colors.ink} />}
        <AppText size={theme.scaledType.ui} weight="medium" accessibilityRole="header"
          style={{ color: colors.ink, fontFamily: uiFont(theme, "medium"), flex: 1 }}>{title}</AppText>
      </View>
      {kind === "uncertain" && request ? (
        <AppText size={theme.scaledType.sm} style={{ color: colors.ink2 }}>{action.label}</AppText>
      ) : null}
      {(kind === "question" || kind === "computer_permission") && waiting.question.trim() ? (
        <AppText size={theme.scaledType.prose} style={{ fontFamily: theme.fonts.regular, color: colors.ink, lineHeight: Math.round(theme.scaledType.prose * theme.scaledType.proseLineHeight) }}>{waiting.question}</AppText>
      ) : null}
      {request && request.fields.length > 0 ? <Fields fields={request.fields} /> : null}
      {request?.raw ? (
        <View style={{ gap: space["2"] }}>
          <Pressable accessibilityRole="button" accessibilityState={{ expanded: rawOpen }} onPress={() => setRawOpen((open) => !open)}
            hitSlop={{ top: 8, bottom: 8 }} style={styles.textAction}>
            <AppText size={theme.scaledType.xs} style={{ color: colors.muted, fontFamily: uiFont(theme), textDecorationLine: "underline" }}>
              {rawOpen ? t("bot.hideRaw") : t("bot.showRaw")}</AppText>
          </Pressable>
          {rawOpen ? (
            <Reveal style={[styles.raw, { backgroundColor: colors.sunken, borderRadius: theme.radius.md, padding: space["3"], borderColor: colors.line }]}>
              <AppText selectable size={theme.scaledType.xs} style={{ color: colors.ink2, fontFamily: theme.fonts.monoRegular }}>{request.raw}</AppText>
            </Reveal>
          ) : null}
        </View>
      ) : null}
      {kind === "uncertain" ? <AppText size={theme.scaledType.sm} style={{ color: colors.muted }}>{t("bot.unknown")}</AppText> : null}
      {waiting.renewed ? (
        <View style={[styles.row, { gap: space["1"] + 2 }]}>
          <RotateCcw size={13} strokeWidth={2} color={colors.muted} />
          <AppText size={theme.scaledType.sm} style={{ color: colors.muted, flex: 1 }}>{t("bot.renewedApproval")}</AppText>
        </View>
      ) : null}
      {kind === "question" && waiting.options?.length ? (
        <View style={{ gap: space["1"] }}>
          {waiting.options.map((option, index) => (
            <OptionRow key={option} letter={String.fromCharCode(65 + (index % 26))} label={option}
              busy={pending === option} disabled={busy} onPress={() => void resume(option)} />
          ))}
        </View>
      ) : kind === "question" ? (
        <View style={[styles.row, { gap: space["2"] }]}>
          <TextInput
            value={answer}
            onChangeText={setAnswer}
            editable={!busy}
            placeholder={t("chat.enterReply")}
            placeholderTextColor={colors.subtle}
            returnKeyType="send"
            disableFullscreenUI
            onSubmitEditing={() => void resume(answer)}
            style={{
              flex: 1, minHeight: theme.scaledControl.touch, paddingHorizontal: space["3"], paddingVertical: space["2"],
              borderRadius: theme.radius.field, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line,
              backgroundColor: colors.canvas, color: colors.ink, fontSize: theme.scaledType.prose, fontFamily: theme.fonts.regular,
            }}
          />
          <PillButton label={t("common.continue")} disabled={!answer.trim()} busy={busy} onPress={() => void resume(answer)} />
        </View>
      ) : (
        <View style={[styles.wrap, { gap: space["2"] }]}>
          {kind === "computer_permission" ? (
            <>
              <PillButton label={t("permission.once")} busy={pending === "allow_once"} disabled={busy} onPress={() => void resume("allow_once")} />
              <PillButton tone="secondary" label={t("bot.alwaysAllowChat")} busy={pending === "allow_session"} disabled={busy} onPress={() => void resume("allow_session")} />
              <PillButton tone="quiet" label={t("permission.deny")} busy={pending === "deny"} disabled={busy} onPress={() => void resume("deny")} />
              {onOpenComputer ? (
                <PillButton tone="quiet" label={t("computer.viewLive")} icon={<MonitorPlay size={15} strokeWidth={2} color={colors.muted} />}
                  onPress={() => { void haptics.tap(); onOpenComputer(); }} />
              ) : null}
            </>
          ) : kind === "uncertain" ? (
            <>
              <PillButton label={t("bot.checkedContinue")} busy={pending === "verified"} disabled={busy} onPress={() => void resume("verified")} />
              <PillButton tone="secondary" label={t("common.stop")} busy={pending === "stop"} disabled={busy} onPress={() => void resume("stop")} />
            </>
          ) : (
            <>
              <PillButton label={t("bot.approve")} busy={pending === "approve"} disabled={busy} onPress={() => void resume("approve")} />
              <PillButton tone="secondary" label={t("bot.deny")} busy={pending === "deny"} disabled={busy} onPress={() => void resume("deny")} />
            </>
          )}
        </View>
      )}
      {expires ? <AppText size={theme.scaledType.xs} style={{ color: colors.subtle, fontFamily: uiFont(theme) }}>{t("bot.expiresAt", { time: expires })}</AppText> : null}
      <ErrorNotice error={error} />
    </Reveal>
  );
}

function OptionRow({ letter, label, onPress, busy, disabled }: { letter: string; label: string; onPress: () => void; busy: boolean; disabled: boolean }) {
  const theme = useTokens();
  const { colors } = theme;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${letter}. ${label}`}
      accessibilityState={{ disabled, busy }}
      disabled={disabled}
      onPress={() => { void haptics.select(); onPress(); }}
      style={({ pressed }) => [styles.option, {
        minHeight: theme.scaledControl.touch + 4,
        borderRadius: theme.radius.md,
        gap: theme.space["3"],
        backgroundColor: pressed || busy ? colors.hover : "transparent",
        opacity: disabled && !busy ? 0.5 : 1,
      }]}
    >
      <View style={[styles.letter, { borderRadius: theme.flags.monoUi ? theme.radius.xs : theme.radius.md, borderColor: colors.lineStrong }]}>
        <AppText size={theme.scaledType.sm} style={{ color: colors.muted, fontFamily: uiFont(theme) }}>{letter}</AppText>
      </View>
      <AppText size={theme.scaledType.prose} style={{ fontFamily: theme.fonts.regular, color: colors.ink, flex: 1 }}>{label}</AppText>
    </Pressable>
  );
}

function Fields({ fields }: { fields: readonly ApprovalField[] }) {
  const theme = useTokens();
  return (
    <View style={[styles.fields, { borderTopColor: theme.colors.line, paddingTop: theme.space["2"], gap: theme.space["2"] }]}>
      {fields.map((field, index) => <FieldRow key={`${field.key}:${index}`} field={field} />)}
    </View>
  );
}

function FieldRow({ field }: { field: ApprovalField }) {
  const theme = useTokens();
  const { colors } = theme;
  const [open, setOpen] = useState(false);
  const mono = field.kind === "json";
  const value = field.kind === "empty" ? "—" : field.value;
  return (
    <View style={field.label ? [styles.row, styles.fieldRow, { gap: theme.space["3"] }] : undefined}>
      {field.label ? (
        <AppText size={theme.scaledType.sm} numberOfLines={2}
          style={[styles.fieldLabel, { color: colors.muted, fontFamily: uiFont(theme) }]}>{field.label}</AppText>
      ) : null}
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <AppText selectable size={mono ? theme.scaledType.xs : theme.scaledType.sm} numberOfLines={field.long && !open ? 3 : undefined}
          style={{ color: field.kind === "empty" ? colors.subtle : colors.ink, fontFamily: mono ? theme.fonts.monoRegular : theme.fonts.regular }}>
          {value}
        </AppText>
        {field.long ? (
          <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen((current) => !current)}
            hitSlop={{ top: 8, bottom: 8 }} style={styles.textAction}>
            <AppText size={theme.scaledType.xs} weight="medium" style={{ color: colors.ink2, fontFamily: uiFont(theme, "medium") }}>
              {open ? t("bot.showLess") : t("bot.showAll")}</AppText>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { alignSelf: "flex-start", width: "100%", maxWidth: 560 },
  receipt: { alignSelf: "flex-start", flexDirection: "row", alignItems: "center", minHeight: 34, maxWidth: "100%" },
  row: { flexDirection: "row", alignItems: "center" },
  wrap: { flexDirection: "row", flexWrap: "wrap", alignItems: "center" },
  fields: { borderTopWidth: StyleSheet.hairlineWidth },
  fieldRow: { alignItems: "flex-start" },
  fieldLabel: { width: "34%", maxWidth: 150 },
  textAction: { alignSelf: "flex-start", minHeight: 24, justifyContent: "center" },
  raw: { borderWidth: StyleSheet.hairlineWidth },
  option: { flexDirection: "row", alignItems: "center", paddingHorizontal: 6 },
  letter: { width: 30, height: 30, borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center" },
});

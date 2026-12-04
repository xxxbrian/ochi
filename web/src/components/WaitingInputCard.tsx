import { t, useI18n } from "../lib/i18n";
import { useMemo, useState, type ReactNode } from "react";
import { Check, ChevronRight, CircleSlash, Clock, FolderOpen, Monitor, ShieldAlert, Wrench } from "lucide-react";
import type { Bot, RunDecision, WaitingInput } from "../lib/types";
import { localizeApproval, parseApproval, type ApprovalField } from "../../../shared/botMessages";
import { decisionOutcome, decisionReceipt, waitingAction } from "../../../shared/botDecisions";
import { BotAvatar } from "./bots/BotAvatar";
import "./waiting-input.css";

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

function Field({ field }: { field: ApprovalField }) {
  const [all, setAll] = useState(false);
  return <div className="wc-field" data-kind={field.kind}>
    {field.label && <dt>{field.label}</dt>}
    <dd data-clamped={field.long && !all ? "true" : undefined}>
      {field.kind === "empty" ? <span className="wc-empty">—</span> : field.kind === "json" ? <code>{field.value}</code> : field.value}
    </dd>
    {field.long && <button type="button" className="wc-more" onClick={() => setAll((value) => !value)}>{t(all ? "bot.showLess" : "bot.showAll")}</button>}
  </div>;
}

function Header({ bot, action, kind }: { bot?: Bot; action: { label: string; phrase: string }; kind?: WaitingInput["kind"] }) {
  const name = bot?.name ?? "Ochi";
  return <header className="wc-head">
    {bot ? <BotAvatar bot={bot} size={20} /> : <span className="wc-mark">{kind === "computer_permission" ? <Monitor className="ic" /> : <ShieldAlert className="ic" />}</span>}
    <span className="wc-title">{kind === "question" || !kind ? t("bot.questionTitle", { name }) : kind === "computer_permission" ? t("bot.permissionTitle", { name })
      : kind === "uncertain" ? (action.label ? t("bot.uncertainActionTitle", { name, action: action.label }) : t("bot.uncertainTitle", { name }))
      : t("bot.wantsTo", { name, action: action.phrase })}</span>
  </header>;
}

/** The one-line receipt a settled wait collapses into, from the server's record or an answer just sent here. */
export function SettledDecision({ decision }: { decision: RunDecision }) {
  const { locale } = useI18n();
  const icon = decision.outcome === "expired" ? <Clock className="ic" /> : decision.outcome === "denied" || decision.outcome === "stopped" ? <CircleSlash className="ic" /> : <Check className="ic" />;
  return <div className="wc-settled" data-kind={decision.outcome}>{icon}<span>{decisionReceipt(decision, t, locale)}</span></div>;
}

/** The decision an answer records, shown until the server reports the same checkpoint. */
function localDecision(waiting: WaitingInput, answer: string): RunDecision {
  return { ...waiting, answer, outcome: decisionOutcome(waiting.kind, answer), at: new Date().toISOString() };
}

export function WaitingInputCard({
  waiting,
  runId,
  onResume,
  bot,
  onSettled,
}: {
  waiting: WaitingInput;
  runId: string;
  onResume: (runId: string, answer: string, checkpointId?: string) => Promise<void>;
  /** The Bot that is waiting; ordinary Sessions show Ochi. */
  bot?: Bot;
  runStatus?: string;
  onSettled?: (runId: string, decision: RunDecision) => void;
}) {
  const { locale } = useI18n();
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [decision, setDecision] = useState<RunDecision | null>(null);
  const [raw, setRaw] = useState(false);
  const request = useMemo(() => waiting.kind === "approval" || waiting.kind === "uncertain" ? localizeApproval(parseApproval(waiting.question), t, locale) : null, [waiting.kind, waiting.question, locale]);
  const action = useMemo(() => waitingAction(waiting, t, locale), [waiting, locale]);

  async function resume(value: string) {
    if (!value.trim() || busy) return;
    const settled = localDecision(waiting, value.trim());
    setBusy(true);
    setError("");
    setDecision(settled);
    try {
      await onResume(runId, value.trim(), waiting.id);
      setAnswer("");
      onSettled?.(runId, settled);
    } catch (reason) {
      setDecision(null);
      setError(reason instanceof Error ? reason.message : t("error.send"));
    } finally {
      setBusy(false);
    }
  }

  if (decision && !busy) return <SettledDecision decision={decision} />;

  let body: ReactNode;
  let buttons: ReactNode;
  if (waiting.kind === "computer_permission") {
    body = <>
      {waiting.question && <p className="wc-reason">{waiting.question}</p>}
      <ul className="wc-caps">
        <li><FolderOpen className="ic" /><b>{t("permission.capFiles")}</b><span>{t("permission.capFilesHint")}</span></li>
        <li><Monitor className="ic" /><b>{t("permission.capDesktop")}</b><span>{t("permission.capDesktopHint")}</span></li>
        <li><Wrench className="ic" /><b>{t("permission.capTools")}</b><span>{t("permission.capToolsHint")}</span></li>
      </ul>
      <p className="wc-note"><ShieldAlert className="ic" />{t("permission.notice")}</p>
    </>;
    buttons = <>
      <button type="button" className="btn primary" disabled={busy} onClick={() => void resume("allow_once")}>{t("bot.allowOnce")}</button>
      <button type="button" className="btn secondary" disabled={busy} onClick={() => void resume("allow_session")}>{t("bot.alwaysAllowChat")}</button>
      <button type="button" className="btn ghost" disabled={busy} onClick={() => void resume("deny")}>{t("bot.deny")}</button>
    </>;
  } else if (request) {
    body = <>
      {waiting.kind === "uncertain" && <p className="wc-reason">{t("bot.unknown")}</p>}
      {request.fields.length > 0 && <dl className="wc-fields">{request.fields.map((field, index) => <Field key={field.key || index} field={field} />)}</dl>}
      {request.raw && <div className="wc-raw">
        <button type="button" className="wc-raw-toggle" aria-expanded={raw} onClick={() => setRaw((value) => !value)}><ChevronRight className="ic" />{t("bot.showRaw")}</button>
        <div className="bot-collapse" data-open={raw} inert={!raw}><div><pre>{request.tool}{"\n"}{request.raw}</pre></div></div>
      </div>}
    </>;
    const options = waiting.options?.length ? waiting.options : waiting.kind === "uncertain" ? ["verified", "stop"] : ["approve", "deny"];
    buttons = options.map((option) => {
      const primary = option === "approve" || option === "verified";
      const label = option === "approve" ? t("bot.approve") : option === "deny" ? t("bot.deny") : option === "verified" ? t("bot.checkedContinue") : option === "stop" ? t("common.stop") : option;
      return <button key={option} type="button" className={`btn ${primary ? "primary" : "ghost"}`} disabled={busy} onClick={() => void resume(option)}>{label}</button>;
    });
  } else {
    body = <>
      <p className="wc-question">{waiting.question}</p>
      {waiting.options?.length ? <div className="wc-options">
        {waiting.options.map((option, index) => <button type="button" key={option} className="wc-option" disabled={busy}
          onClick={() => void resume(option)}>
          <span className="wc-letter" aria-hidden="true">{LETTERS[index] ?? "•"}</span><span>{option}</span>
        </button>)}
      </div> : <form className="wc-free" onSubmit={(event) => { event.preventDefault(); void resume(answer); }}>
        <input className="input" value={answer} onChange={(event) => setAnswer(event.target.value)} placeholder={t("waiting.placeholder")} aria-label={t("waiting.reply")} disabled={busy} />
        <button type="submit" className="btn primary" disabled={!answer.trim() || busy}>{t("common.continue")}</button>
      </form>}
    </>;
  }
  return (
    <section className="wait-card" data-kind={waiting.kind ?? "question"} aria-busy={busy}>
      <Header bot={bot} action={action} kind={waiting.kind} />
      {waiting.renewed && <p className="wc-renewed"><ShieldAlert className="ic" />{t("bot.renewedApproval")}</p>}
      {body}
      {buttons && <div className="wc-actions">{buttons}</div>}
      {error && <p className="form-error" role="alert">{error}</p>}
    </section>
  );
}

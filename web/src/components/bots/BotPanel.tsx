import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, ChevronLeft, ChevronRight, Clock, FileText, Monitor, MoreHorizontal, Pencil, Plus, Archive, X, Trash2 } from "lucide-react";
import type { Bot, BotAccess, BotMemory, BotRoutine, ComputerState, Plugin, Project, ProjectFileGrant } from "../../../../shared/contracts";
import { api, botsApi } from "../../lib/api";
import { t, useI18n } from "../../lib/i18n";
import { toast } from "../ui/Toast";
import { ActionMenu, MenuAction, MenuSeparator } from "../ui/Menu";
import { SelectField } from "../ui/Select";
import { Modal } from "../Modal";
import { Toggle } from "../settings/ui";
import { BotAvatar } from "./BotAvatar";
import { RoutineDetail, routineSummary } from "./RoutineDetail";
import "./bot-panel.css";

export type PanelMode = "push" | "overlay" | "page";
type Page = { kind: "main" } | { kind: "routine"; routine?: BotRoutine } | { kind: "files" } | { kind: "memory" };
type Details = { access: BotAccess; plugins: Plugin[]; memories: BotMemory[]; routines: BotRoutine[] };

/** Panel chrome shared by the Bot and group panels: top bar, paged body, slide transitions. */
export function PanelFrame({ mode, title, onBack, onClose, actions, pageKey, direction, children, label }: {
  mode: PanelMode;
  title?: string;
  label: string;
  onBack?: () => void;
  onClose: () => void;
  actions?: ReactNode;
  pageKey: string;
  direction: 1 | -1;
  children: ReactNode;
}) {
  useI18n();
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (mode === "push") return;
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape" && !document.querySelector(".modal, .pop")) onClose(); };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [mode, onClose]);
  return <>
    {mode === "overlay" && <div className="bp-scrim" onClick={onClose} />}
    <aside className="bot-panel" data-mode={mode} aria-label={label}>
      <header className="bp-bar">
        {onBack ? <button type="button" className="icon-btn" onClick={onBack} aria-label={t("bot.back")}><ChevronLeft className="ic" /></button> : <span className="bp-bar-gap" />}
        <h2 className="bp-bar-title">{title}</h2>
        {actions}
        <button ref={closeRef} type="button" className="icon-btn" onClick={onClose} aria-label={t("common.close")}><X className="ic" /></button>
      </header>
      <div className="bp-scroll">
        <div className="bp-page" key={pageKey} data-dir={direction}>{children}</div>
      </div>
    </aside>
  </>;
}

export function PanelSection({ title, children, note, extra }: { title?: ReactNode; children: ReactNode; note?: ReactNode; extra?: ReactNode }) {
  return <section className="bp-sec">
    {(title || extra) && <div className="bp-sec-h"><h3>{title}</h3>{extra}</div>}
    {children}
    {note && <p className="bp-note">{note}</p>}
  </section>;
}

function computerStatus(state: ComputerState | null, bot: Bot) {
  if (!state) return "";
  if (!state.available) return t("bot.computerOff");
  if (state.busy && state.owner_session_id === bot.session_id) return t("bot.computerInUse");
  return t("bot.computerReady");
}

export function BotPanel({ bot, mode, busy, waiting, projects, processVisible, onClose, onEditProfile, onOpenComputer, onArchive }: {
  bot: Bot;
  mode: PanelMode;
  busy: boolean;
  waiting: boolean;
  projects: Project[];
  /** Administrator Bot policy; routine results follow the chat's presentation. */
  processVisible: boolean;
  onClose: () => void;
  onEditProfile: () => void;
  onOpenComputer: () => void;
  onArchive: () => Promise<void>;
}) {
  useI18n();
  const [page, setPage] = useState<Page>({ kind: "main" });
  const [direction, setDirection] = useState<1 | -1>(1);
  const [details, setDetails] = useState<Details | null>(null);
  const [computer, setComputer] = useState<ComputerState | null>(null);
  const [error, setError] = useState("");
  const [archiving, setArchiving] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [hiddenMemories, setHiddenMemories] = useState<Set<string>>(new Set());
  const [pending, setPending] = useState<string | null>(null);
  const botId = bot.id;
  const load = useCallback(async (signal?: AbortSignal) => {
    const [access, plugins, memories, routines] = await Promise.all([
      botsApi.access(botId), api.plugins(signal), botsApi.memories(botId), botsApi.routines(botId),
    ]);
    if (!signal?.aborted) setDetails({ access, plugins, memories, routines });
    return routines;
  }, [botId]);
  useEffect(() => {
    const request = new AbortController();
    setDetails(null);
    setPage({ kind: "main" });
    void load(request.signal).catch((reason) => { if (!request.signal.aborted) setError(reason instanceof Error ? reason.message : t("error.load")); });
    return () => request.abort();
  }, [load]);
  useEffect(() => {
    let alive = true;
    const read = () => void api.computerState(bot.session_id).then((state) => { if (alive) setComputer(state); }).catch(() => undefined);
    read();
    const timer = window.setInterval(read, 10000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [bot.session_id]);
  const go = (next: Page) => { setDirection(next.kind === "main" ? -1 : 1); setPage(next); };
  async function act(key: string, operation: () => Promise<void>) {
    if (pending) return;
    setPending(key);
    setError("");
    try { await operation(); await load(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : t("error.save")); }
    finally { setPending(null); }
  }
  const memories = details?.memories.filter((item) => !hiddenMemories.has(item.id)) ?? [];
  function deleteMemory(memory: BotMemory) {
    setHiddenMemories((current) => new Set(current).add(memory.id));
    const restore = () => setHiddenMemories((current) => { const next = new Set(current); next.delete(memory.id); return next; });
    toast(t("memory.deleted"), {
      icon: "check",
      duration: 6000,
      action: { label: t("common.undo"), run: restore },
      onDismiss: (reason) => {
        if (reason === "action") return;
        void botsApi.deleteMemory(botId, memory.id).then(() => load()).catch((cause) => {
          restore();
          toast(cause instanceof Error ? cause.message : t("error.delete"), { icon: "info" });
        });
      },
    });
  }
  const plugins = details?.plugins.filter((plugin) => plugin.effective_enabled || details.access.plugins.includes(plugin.id)) ?? [];

  let title: string | undefined;
  let body: ReactNode;
  if (page.kind === "routine") {
    title = t("bot.routine");
    body = <RoutineDetail botId={botId} routine={page.routine} processVisible={processVisible} onDone={async () => { await load(); go({ kind: "main" }); }}
      onSaved={async (saved) => {
        const routines = await load();
        setPage({ kind: "routine", routine: routines?.find((item) => item.id === saved.id) ?? saved });
      }}
      onRan={() => {
        // A run lands in history once it starts; read it again shortly after.
        window.setTimeout(() => void load().then((routines) => setPage((current) => current.kind === "routine" && current.routine
          ? { kind: "routine", routine: routines?.find((item) => item.id === current.routine!.id) ?? current.routine } : current)).catch(() => undefined), 2500);
      }} />;
  } else if (page.kind === "files") {
    title = t("bot.projectFiles");
    body = details && <ProjectFilesPage botId={botId} access={details.access} projects={projects} pending={pending} onAct={act} />;
  } else if (page.kind === "memory") {
    title = t("bot.memory");
    body = <PanelSection note={t("bot.memoryNote")}>
      {memories.length ? <div className="bp-card">
        {memories.map((memory) => <div className="bp-row bp-memory" key={memory.id}>
          <span className="bp-row-text"><b className="bp-wrap">{memory.content}</b>{memory.excerpt && <small className="bp-quote">“{memory.excerpt}”</small>}</span>
          <button type="button" className="icon-btn sm" aria-label={t("common.delete")} title={t("common.delete")} onClick={() => deleteMemory(memory)}><Trash2 className="ic" /></button>
        </div>)}
      </div> : <p className="bp-empty">{t("bot.noMemory")}</p>}
    </PanelSection>;
  } else {
    body = <>
      <div className="bp-identity">
        <button type="button" className="bp-avatar-btn" onClick={onEditProfile} aria-label={t("bot.editProfile")}>
          <BotAvatar bot={bot} size={72} alive busy={busy} attention={waiting} />
        </button>
        <h2>{bot.name}</h2>
        {bot.description && <p>{bot.description}</p>}
        <button type="button" className="btn secondary sm bp-edit" onClick={onEditProfile}><Pencil className="ic" />{t("bot.editProfile")}</button>
      </div>
      <PanelSection title={t("computer.title")}>
        <div className="bp-card">
          <div className="bp-row bp-computer">
            <span className="bp-tile"><Monitor className="ic" /></span>
            <span className="bp-row-text"><b>{t("bot.ownComputer")}</b><small data-busy={computer?.busy && computer.owner_session_id === bot.session_id || undefined}>{computerStatus(computer, bot) || " "}</small></span>
            <button type="button" className="btn secondary sm" onClick={onOpenComputer}>{t("bot.openComputer")}</button>
          </div>
        </div>
      </PanelSection>
      <PanelSection title={t("bot.routines")}>
        <div className="bp-card">
          {details?.routines.map((routine) => <div className="bp-row bp-row-btn" key={routine.id} role="button" tabIndex={0}
            onClick={(event) => { if (!(event.target as Element).closest(".toggle")) go({ kind: "routine", routine }); }}
            onKeyDown={(event) => { if ((event.key === "Enter" || event.key === " ") && event.target === event.currentTarget) { event.preventDefault(); go({ kind: "routine", routine }); } }}>
            <span className="bp-tile"><Clock className="ic" /></span>
            <span className="bp-row-text"><b>{routine.schedule.name}</b><small>{routineSummary(routine)}</small></span>
            <Toggle checked={routine.schedule.enabled} label={t("bot.routineActiveName", { name: routine.schedule.name })} disabled={pending === routine.id}
              onChange={(enabled) => void act(routine.id, async () => { await botsApi.saveRoutine(botId, { ...routine, schedule: { ...routine.schedule, enabled } }); })} />
          </div>)}
          {!details && <div className="bp-row"><span className="skel line" style={{ width: "60%" }} /></div>}
          <button type="button" className="bp-row bp-row-btn bp-add" onClick={() => go({ kind: "routine" })}>
            <span className="bp-row-text"><b>{t("bot.newRoutine")}</b></span><Plus className="ic" />
          </button>
        </div>
      </PanelSection>
      <PanelSection title={t("bot.connections")} note={t("bot.accessNote")}>
        <div className="bp-card">
          {plugins.map((plugin) => <div className="bp-row" key={plugin.id}>
            <span className="bp-row-text"><b>{plugin.name}</b>{plugin.description && <small className="bp-clamp">{plugin.description}</small>}</span>
            <Toggle checked={details!.access.plugins.includes(plugin.id)} label={plugin.name} disabled={pending === plugin.id}
              onChange={(enabled) => void act(plugin.id, () => botsApi.setPlugin(botId, plugin.id, enabled))} />
          </div>)}
          <button type="button" className="bp-row bp-row-btn" onClick={() => go({ kind: "files" })}>
            <span className="bp-tile"><FileText className="ic" /></span>
            <span className="bp-row-text"><b>{t("bot.projectFiles")}</b></span>
            <span className="bp-value tnum">{details?.access.files.length ?? ""}</span><ChevronRight className="ic bp-chev" />
          </button>
        </div>
      </PanelSection>
      <PanelSection title={t("bot.memory")}>
        <div className="bp-card">
          <button type="button" className="bp-row bp-row-btn" onClick={() => go({ kind: "memory" })}>
            <span className="bp-row-text"><b>{t("bot.memoryNotes")}</b></span>
            <span className="bp-value tnum">{details ? memories.length : ""}</span><ChevronRight className="ic bp-chev" />
          </button>
        </div>
      </PanelSection>
      <div className="bp-danger">
        <button type="button" className="btn danger-ghost" onClick={() => setConfirmArchive(true)}><Archive className="ic" />{t("bot.archive")}</button>
      </div>
    </>;
  }
  return <>
    <PanelFrame mode={mode} label={t("bot.panel", { name: bot.name })} title={title} onClose={onClose} pageKey={page.kind === "routine" ? `routine:${page.routine?.id ?? "new"}` : page.kind}
      direction={direction} onBack={page.kind === "main" ? undefined : () => go({ kind: "main" })}
      actions={page.kind === "main" ? <ActionMenu label={t("bot.more")} trigger={<MoreHorizontal className="ic" />}>
        <MenuAction onClick={onEditProfile}><Pencil className="ic" />{t("bot.editProfile")}</MenuAction>
        <MenuAction onClick={onOpenComputer}><Monitor className="ic" />{t("bot.openComputer")}</MenuAction>
        <MenuSeparator />
        <MenuAction danger onClick={() => setConfirmArchive(true)}><Archive className="ic" />{t("bot.archive")}</MenuAction>
      </ActionMenu> : undefined}>
      {error && <p className="form-error bp-error" role="alert">{error}</p>}
      {body}
    </PanelFrame>
    {confirmArchive && <Modal title={t("bot.archiveConfirm", { name: bot.name })} size="small" onClose={() => setConfirmArchive(false)} dismissible={!archiving}
      footer={<>
        <button type="button" className="btn secondary" disabled={archiving} onClick={() => setConfirmArchive(false)}>{t("common.cancel")}</button>
        <button type="button" className={`btn danger${archiving ? " btn-progress" : ""}`} disabled={archiving} onClick={() => {
          setArchiving(true);
          void onArchive().catch((reason) => setError(reason instanceof Error ? reason.message : t("error.save")))
            .finally(() => { setArchiving(false); setConfirmArchive(false); });
        }}>{t("bot.archive")}</button>
      </>}>
      <p className="dialog-body">{t("bot.archiveBody")}</p>
    </Modal>}
  </>;
}


function ProjectFilesPage({ botId, access, projects, pending, onAct }: {
  botId: string;
  access: BotAccess;
  projects: Project[];
  pending: string | null;
  onAct: (key: string, operation: () => Promise<void>) => Promise<void>;
}) {
  useI18n();
  const [project, setProject] = useState(projects[0]?.id ?? "");
  const [files, setFiles] = useState<ProjectFileGrant[] | null>(null);
  const [sharing, setSharing] = useState(false);
  useEffect(() => {
    if (!sharing || !project) return;
    let alive = true;
    setFiles(null);
    void botsApi.projectFiles(project).then((value) => { if (alive) setFiles(value); }).catch(() => { if (alive) setFiles([]); });
    return () => { alive = false; };
  }, [project, sharing]);
  const granted = useMemo(() => new Set(access.files.map((file) => file.artifact_id)), [access.files]);
  const projectName = (id: string) => projects.find((item) => item.id === id)?.name ?? "";
  return <>
    <PanelSection note={t("bot.accessNote")}>
      {access.files.length ? <div className="bp-card">
        {access.files.map((file) => <div className="bp-row" key={file.artifact_id}>
          <span className="bp-tile"><FileText className="ic" /></span>
          <span className="bp-row-text"><b className="bp-wrap">{file.name}</b><small>{projectName(file.project_id)}</small></span>
          <button type="button" className="btn ghost sm" disabled={pending === file.artifact_id}
            onClick={() => void onAct(file.artifact_id, () => botsApi.setProjectFile(botId, file, false))}>{t("bot.revoke")}</button>
        </div>)}
      </div> : <p className="bp-empty">{t("bot.noFiles")}</p>}
    </PanelSection>
    <PanelSection title={sharing ? t("bot.shareFiles") : undefined}>
      {!sharing ? <button type="button" className="btn secondary bp-wide" disabled={!projects.length} onClick={() => setSharing(true)}><Plus className="ic" />{t("bot.shareFiles")}</button> : <>
        <SelectField value={project} label={t("projects.title")} options={projects.map((item) => ({ value: item.id, label: item.name }))} onChange={setProject} />
        <div className="bp-card bp-picker">
          {files === null ? <div className="bp-row"><span className="skel line" style={{ width: "50%" }} /></div>
            : files.length === 0 ? <p className="bp-empty">{t("bot.noProjectFiles")}</p>
            : files.map((file) => {
              const on = granted.has(file.artifact_id);
              return <button type="button" role="checkbox" aria-checked={on} className="bp-row bp-row-btn" key={file.artifact_id}
                disabled={pending === file.artifact_id} aria-label={t(on ? "bot.revokeFile" : "bot.shareFile", { name: file.name })}
                onClick={() => void onAct(file.artifact_id, () => botsApi.setProjectFile(botId, file, !on))}>
                <span className="bp-tile"><FileText className="ic" /></span>
                <span className="bp-row-text"><b className="bp-wrap">{file.name}</b></span>
                <span className="member-check" aria-hidden="true">{on && <Check className="ic" />}</span>
              </button>;
            })}
        </div>
      </>}
      {!projects.length && <p className="bp-note">{t("bot.noProjects")}</p>}
    </PanelSection>
  </>;
}

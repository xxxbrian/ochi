import { Picker, Text, View, signal, type Signal } from "nsh";
import { t } from "nsh/i18n";
import { sessionUser, transport } from "../../lib/state";
import {
  Button,
  ConfirmDialog,
  EmptyState,
  IconButton,
  InputField,
  OchiMenu,
  SegmentedControl,
  SelectControl,
  SwitchControl,
} from "../../ui";
import { enc } from "../../lib/transport";
import type { ArtifactDto, UserAccountDto } from "../settings/api";
import { AsyncView, Banner, FormDialog, Hint, Section, attempt } from "../settings/kit";
import { ADMIN_PREFIX, AdminItem, adminComponents, adminList } from "./common";

interface Skill {
  id: string;
  name: string;
  description: string;
  source?: string;
  ref?: string;
  subdir?: string;
  enabled: boolean;
  content?: string;
  files?: { path: string }[];
}

const path = `${ADMIN_PREFIX}/skills`;
const SKILL_ARCHIVE_BYTES = 32 * 1024 * 1024;
const CURRENT_WORKSPACE = "current";
type Source = "git" | "bundle" | "inline";
const sourceType = (source?: string): Source =>
  source === "inline" ? "inline" : /^(https?:\/\/|git@|ssh:\/\/)/.test(source ?? "") ? "git" : "bundle";

export function SkillsAdmin(props: { owner: (id: string) => string | undefined; onChange: () => void }) {
  const skills = adminComponents<Skill>("skills");
  const editor = signal<Partial<Skill> | null>(null);
  const original = signal<Skill | null>(null);
  const source = signal<Source>("git");
  const archive = signal<ArtifactDto | null>(null);
  const picking = signal(false);
  const preparing = signal<Skill | null>(null);
  const deleting = signal<Skill | null>(null);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const notice = signal<string | null>(null);
  const formError = signal<string | null>(null);
  const deleteError = signal<string | null>(null);
  const existingArchive = () => original() && sourceType(original()?.source) === "bundle";
  const patch = (next: Partial<Skill>) => editor.set({ ...editor(), ...next });
  const changed = async () => {
    props.onChange();
    await skills.reload();
  };

  const edit = async (skill?: Skill) => {
    if (busy()) return;
    formError.set(null);
    archive.set(null);
    if (!skill) {
      original.set(null);
      source.set("git");
      editor.set({ source: "", enabled: true });
      return;
    }
    const result = await attempt({ busy, error }, () => transport.get<Skill>(`${path}/${enc(skill.id)}`));
    if (result) {
      original.set(result);
      source.set(sourceType(result.source));
      editor.set({ ...result });
    }
  };
  const canSave = () =>
    editor() &&
    (source() === "inline"
      ? Boolean(editor()?.content?.trim())
      : source() === "bundle"
        ? Boolean(archive() || existingArchive())
        : Boolean(editor()?.source?.trim()));
  const chooseArchive = async () => {
    if (busy() || picking()) return;
    const uploaded = await attempt({ busy: picking, error: formError }, async () => {
      const [item] = await Picker.pickFiles({
        multiple: false,
        maxSize: SKILL_ARCHIVE_BYTES,
        filters: [{ name: t("admin.archive"), extensions: ["zip", "tar", "gz", "tgz"] }],
      });
      if (!item) return;
      if (!item.file || item.file.size > SKILL_ARCHIVE_BYTES) throw new Error(t("error.fileTooLarge"));
      const form = new FormData();
      form.append("file", item.file, item.name);
      return transport.requestJson<ArtifactDto>("POST", "/api/v1/files", { body: form });
    });
    if (uploaded) archive.set(uploaded);
  };
  const save = async () => {
    const draft = editor();
    const old = original();
    const selectedArchive = archive();
    if (!draft || !canSave() || busy() || picking()) return;
    const body = {
      enabled: draft.enabled ?? true,
      ...(source() === "inline" && (old?.source !== "inline" || old?.content !== draft.content)
        ? { source: "inline", content: draft.content }
        : {}),
      ...(source() === "bundle"
        ? selectedArchive
          ? { artifact_id: selectedArchive.id }
          : old?.content !== draft.content
            ? { content: draft.content }
            : {}
        : {}),
      ...(source() === "git" &&
      (!old || old.source !== draft.source || old.ref !== draft.ref || old.subdir !== draft.subdir)
        ? { source: draft.source?.trim(), ref: draft.ref?.trim() ?? "", subdir: draft.subdir?.trim() ?? "" }
        : source() === "git" && old?.content !== draft.content
          ? { content: draft.content }
          : {}),
    };
    const saved = await attempt({ busy, error: formError }, () =>
      draft.id ? transport.patch<Skill>(`${path}/${enc(draft.id)}`, body) : transport.post<Skill>(path, body),
    );
    if (saved) {
      editor.set(null);
      notice.set(t("admin.saved"));
      await changed();
    }
  };
  const validate = async (skill: Skill) => {
    if (busy()) return;
    const result = await attempt({ busy, error }, async () => {
      const result = await transport.post<{ ok: boolean; error?: string }>(`${path}/${enc(skill.id)}/test`, {});
      if (!result.ok) throw new Error(result.error ?? t("admin.validationFailed"));
      return true;
    });
    if (result) notice.set(t("admin.validationPassed"));
  };
  const update = async (skill: Skill) => {
    if (busy()) return;
    const result = await attempt({ busy, error }, async () => {
      const detail = await transport.get<Skill>(`${path}/${enc(skill.id)}`);
      return transport.patch<Skill>(`${path}/${enc(skill.id)}`, {
        source: detail.source,
        ref: detail.ref,
        subdir: detail.subdir,
        enabled: detail.enabled,
      });
    });
    if (result) {
      notice.set(t("admin.updated"));
      await changed();
    }
  };
  const remove = async () => {
    const skill = deleting();
    if (!skill || busy() || props.owner(skill.id)) return;
    const ok = await attempt({ busy, error: deleteError }, async () => {
      await transport.delete(`${path}/${enc(skill.id)}`);
      return true;
    });
    if (ok) {
      deleting.set(null);
      await changed();
    }
  };

  return (
    <>
      <Section
        title={t("admin.skillComponents")}
        description={t("admin.skillsCardHint", { count: skills.data()?.length ?? 0 })}
        trailing={
          <Button
            size="sm"
            variant="primary"
            icon="plus"
            label={t("admin.installSkill")}
            disabled={busy() || !skills.data()}
            onPress={() => void edit()}
          />
        }
      >
        <Banner text={error()} />
        <Banner text={notice()} tone="success" />
        <AsyncView loader={skills} rows={2}>
          {(items) => (
            <If when={items().length} else={<EmptyState icon="file-code" title={t("admin.noSkills")} />}>
              <Each of={items()} key={(item) => item.id}>
                {(skill) => (
                  <AdminItem
                    icon="file-code"
                    title={skill().name}
                    subtitle={skill().description || skill().source}
                    onPress={() => void edit(skill())}
                    actions={
                      <OchiMenu
                        align="end"
                        trigger={
                          <IconButton
                            icon="more-horizontal"
                            size="sm"
                            accessibilityLabel={t("admin.skillActions")}
                            disabled={busy()}
                          />
                        }
                        entries={[
                          { label: t("admin.details"), icon: "edit", onSelect: () => void edit(skill()) },
                          { label: t("admin.validate"), icon: "check", onSelect: () => void validate(skill()) },
                          {
                            label: t("admin.installDependencies"),
                            icon: "terminal",
                            onSelect: () => preparing.set(skill()),
                          },
                          ...(sourceType(skill().source) === "git"
                            ? [{ label: t("admin.update"), icon: "refresh", onSelect: () => void update(skill()) }]
                            : []),
                          {
                            label: t("common.delete"),
                            icon: "trash",
                            destructive: true,
                            disabled: Boolean(props.owner(skill().id)),
                            onSelect: () => {
                              deleteError.set(null);
                              deleting.set(skill());
                            },
                          },
                        ]}
                      />
                    }
                  />
                )}
              </Each>
            </If>
          )}
        </AsyncView>
      </Section>
      <FormDialog
        open={editor() !== null}
        title={t(editor()?.id ? "admin.skillDetails" : "admin.installSkill")}
        saving={busy()}
        saveDisabled={!canSave() || picking()}
        error={formError()}
        onSave={() => void save()}
        onClose={() => {
          if (!busy() && !picking()) editor.set(null);
        }}
      >
        <SegmentedControl<Source>
          accessibilityLabel={t("admin.skillComponents")}
          value={source()}
          options={[
            { value: "git", label: "Git" },
            { value: "bundle", label: t("admin.archive") },
            { value: "inline", label: t("admin.inlineSource") },
          ]}
          onChange={(value) => {
            if (busy() || picking()) return;
            source.set(value);
            if (value === "git" && sourceType(editor()?.source) !== "git") patch({ source: "" });
          }}
        />
        <If when={source() === "git"}>
          <InputField
            label={t("admin.repositoryURL")}
            value={editor()?.source ?? ""}
            autoCapitalize="none"
            autoCorrect={false}
            onChange={({ value }) => patch({ source: value })}
            onSubmit={() => void save()}
          />
          <InputField
            label={t("admin.branchOrVersion")}
            value={editor()?.ref ?? ""}
            onChange={({ value }) => patch({ ref: value })}
            onSubmit={() => void save()}
          />
          <InputField
            label={t("admin.repositoryDirectory")}
            value={editor()?.subdir ?? ""}
            onChange={({ value }) => patch({ subdir: value })}
            onSubmit={() => void save()}
          />
        </If>
        <If when={source() === "bundle"}>
          <View class="gap-2 items-start">
            <If when={archive()?.name}>
              {(name) => <Text class="text-xs text-muted-foreground">{name()}</Text>}
            </If>
            <Button
              icon="upload"
              label={t("admin.chooseArchive")}
              loading={picking()}
              loadingLabel={t("admin.uploadingEllipsis")}
              disabled={busy()}
              onPress={() => void chooseArchive()}
            />
          </View>
        </If>
        <If when={source() === "inline" || (editor()?.id && !(source() === "bundle" && archive()))}>
          <InputField
            label="SKILL.md"
            multiline
            value={editor()?.content ?? ""}
            inputClass="min-h-[180px] font-mono"
            onChange={({ value }) => patch({ content: value })}
          />
        </If>
        <If when={original()?.files?.length && !(source() === "bundle" && archive())}>
          <View class="gap-1">
            <Text class="text-xs font-medium text-foreground">{t("admin.files")}</Text>
            <Each of={original()?.files ?? []} key={(file) => file.path}>
              {(file) => <Text class="text-[11px] text-muted-foreground font-mono">{file().path}</Text>}
            </Each>
          </View>
        </If>
        <SwitchControl
          checked={editor()?.enabled ?? true}
          label={t("common.enabled")}
          onChange={(enabled) => patch({ enabled })}
        />
      </FormDialog>
      <If when={preparing()}>
        {(skill) => <SkillPreparationDialog skill={skill()} busy={busy} onClose={() => preparing.set(null)} />}
      </If>
      <ConfirmDialog
        open={deleting() !== null}
        destructive
        loading={busy()}
        title={t("admin.deleteSkillQuestion")}
        description={deleteError() ?? t("admin.deleteNamed", { name: deleting()?.name ?? "" })}
        confirmLabel={t("common.delete")}
        onConfirm={() => void remove()}
        onClose={() => {
          if (!busy()) deleting.set(null);
        }}
      />
    </>
  );
}

function SkillPreparationDialog(props: { skill: Skill; busy: Signal<boolean>; onClose: () => void }) {
  const users = adminList<UserAccountDto>("/users");
  const target = signal(CURRENT_WORKSPACE);
  const command = signal("");
  const output = signal("");
  const error = signal<string | null>(null);

  const prepare = async () => {
    if (!command().trim() || props.busy()) return;
    output.set("");
    const result = await attempt({ busy: props.busy, error }, async () => {
      const value = await transport.post<{
        stdout?: string;
        stderr?: string;
        timed_out?: boolean;
        isError?: boolean;
        exit_code?: number;
      }>(`${path}/${enc(props.skill.id)}/install`, {
        command: command(),
        user_id: target() === CURRENT_WORKSPACE ? "" : target(),
        timeout_ms: 120_000,
      });
      if (value.timed_out) throw new Error(t("error.installTimeout"));
      if (value.isError || (typeof value.exit_code === "number" && value.exit_code !== 0)) {
        const exit = value.exit_code === undefined ? "" : ` (${value.exit_code})`;
        throw new Error(value.stderr?.trim().slice(-1000) || `${t("error.install")}${exit}`);
      }
      return [value.stdout, value.stderr].filter(Boolean).join("\n") || t("admin.installationComplete");
    });
    if (result) output.set(result);
  };

  return (
    <FormDialog
      open
      title={t("admin.installDependenciesNamed", { name: props.skill.name })}
      saveLabel={t("admin.execute")}
      saveDisabled={!command().trim()}
      saving={props.busy()}
      error={error()}
      onSave={() => void prepare()}
      onClose={() => { if (!props.busy()) props.onClose(); }}
    >
      <SelectControl
        label={t("admin.skillTargetWorkspace")}
        value={target()}
        items={[
          { value: CURRENT_WORKSPACE, title: t("admin.skillCurrentWorkspace") },
          ...(users.data() ?? [])
            .filter((user) => user.id !== sessionUser()?.id)
            .map((user) => ({ value: user.id, title: user.username })),
        ]}
        disabled={props.busy()}
        onChange={(value) => target.set(value ?? CURRENT_WORKSPACE)}
      />
      <Hint text={t("admin.skillPreparationScope")} />
      <Banner text={users.error()} />
      <InputField
        label={t("admin.command")}
        value={command()}
        multiline
        disabled={props.busy()}
        autoCapitalize="none"
        autoCorrect={false}
        inputClass="min-h-[96px] font-mono"
        onChange={({ value }) => command.set(value)}
      />
      <If when={output()}>
        {(value) => <Text class="rounded-(--radius-field) bg-field p-3 text-xs font-mono text-foreground">{value()}</Text>}
      </If>
    </FormDialog>
  );
}

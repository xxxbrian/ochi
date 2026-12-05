import { useCallback, useEffect, useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { useFocusEffect } from "expo-router";
import { ChevronLeft, FileText, FolderOpen, Plus } from "lucide-react-native";
import type { BotAccess, Project, ProjectFileGrant } from "../../../../shared/contracts";
import { api, botsApi } from "../../lib/api";
import { t, useI18n } from "../../lib/i18n";
import { haptics } from "../../lib/haptics";
import { errorForDisplay, errorText, type DisplayError } from "../../lib/errors";
import { SkelRows, toast, useTokens } from "../../ui/Primitives";
import { Sheet } from "../../ui/Sheet";
import { AppText, ErrorNotice } from "../../components/ScreenChrome";
import { InsetCard, InsetRow, InsetSection, PillButton } from "./Inset";
import { PanelFrame, type PanelNav } from "./PanelFrame";

/** Files this Bot may read, with Revoke, and a project → file picker to share more. */
export function ProjectFilesPage({ nav }: { nav: PanelNav }) {
  useI18n();
  const theme = useTokens();
  const { colors } = theme;
  const botId = nav.botId;
  const [access, setAccess] = useState<BotAccess>();
  const [projects, setProjects] = useState<Project[]>();
  const [error, setError] = useState<DisplayError>("");
  const [pending, setPending] = useState("");
  const [picker, setPicker] = useState(false);
  const [project, setProject] = useState<Project>();
  const [files, setFiles] = useState<ProjectFileGrant[]>();
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const load = useCallback(async () => {
    try {
      const [grants, list] = await Promise.all([botsApi.access(botId), api.projects()]);
      if (!alive.current) return;
      setAccess(grants);
      setProjects(list);
      setError("");
    } catch (reason) {
      if (alive.current) setError(errorForDisplay(reason, "error.load"));
    }
  }, [botId]);
  useFocusEffect(useCallback(() => { void load(); }, [load]));
  useEffect(() => {
    if (!project) return;
    let active = true;
    setFiles(undefined);
    void botsApi.projectFiles(project.id).then((items) => { if (active) setFiles(items); })
      .catch((reason) => { if (active) { setFiles([]); setError(errorForDisplay(reason, "error.load")); } });
    return () => { active = false; };
  }, [project]);

  async function setGrant(file: ProjectFileGrant, enabled: boolean) {
    if (pending) return;
    setPending(file.artifact_id);
    try {
      await botsApi.setProjectFile(botId, file, enabled);
      void haptics.success();
      setAccess((current) => current && {
        ...current,
        files: enabled ? [...current.files, file] : current.files.filter((item) => item.artifact_id !== file.artifact_id),
      });
    } catch (reason) {
      void haptics.error();
      toast(errorText(errorForDisplay(reason, "error.save")), { icon: "error" });
    } finally {
      if (alive.current) setPending("");
    }
  }
  const granted = new Set(access?.files.map((file) => file.artifact_id));
  const projectName = (id: string) => projects?.find((item) => item.id === id)?.name;
  const closePicker = () => { setPicker(false); setProject(undefined); };

  return (
    <>
      <PanelFrame nav={nav} title={t("bot.projectFiles")}>
        <ErrorNotice error={error} />
        <InsetSection footer={t("bot.accessNote")}>
          {access ? (
            access.files.length ? (
              <InsetCard>
                {access.files.map((file) => (
                  <InsetRow key={file.artifact_id} icon={FileText} title={file.name} titleLines={1} detail={projectName(file.project_id)} detailLines={1}
                    trailing={<PillButton label={t("bot.revoke")} busy={pending === file.artifact_id} disabled={Boolean(pending)}
                      onPress={() => void setGrant(file, false)} />}
                  />
                ))}
              </InsetCard>
            ) : (
              <AppText size={theme.type.ui} style={{ color: colors.muted, paddingHorizontal: theme.space["4"] }}>{t("bot.noFiles")}</AppText>
            )
          ) : <SkelRows count={2} />}
        </InsetSection>
        <InsetCard>
          <InsetRow title={t("bot.shareFiles")} tinted disabled={!projects?.length} onPress={() => setPicker(true)}
            detail={projects && !projects.length ? t("project.none") : undefined}
            trailing={<Plus size={19} strokeWidth={1.9} color={colors.accent} />} />
        </InsetCard>
      </PanelFrame>
      <Sheet visible={picker} title={project ? project.name : t("bot.chooseProject")} onClose={closePicker} height="large">
        <ScrollView contentContainerStyle={{ padding: theme.space["4"], gap: theme.space["4"] }} keyboardShouldPersistTaps="handled">
          {project ? (
            <>
              <View style={{ alignSelf: "flex-start" }}>
                <PillButton icon={ChevronLeft} label={t("bot.chooseProject")} onPress={() => setProject(undefined)} />
              </View>
              {files ? files.length ? (
                <InsetCard>
                  {files.map((file) => {
                    const on = granted.has(file.artifact_id);
                    return <InsetRow key={file.artifact_id} icon={FileText} title={file.name} titleLines={1}
                      accessibilityLabel={t(on ? "bot.revokeFile" : "bot.shareFile", { name: file.name })}
                      trailing={<PillButton label={t(on ? "bot.revoke" : "bot.share")} primary={!on} busy={pending === file.artifact_id}
                        disabled={Boolean(pending)} onPress={() => void setGrant(file, !on)} />} />;
                  })}
                </InsetCard>
              ) : <AppText size={theme.type.ui} style={{ color: colors.muted }}>{t("bot.noProjectFiles")}</AppText> : <SkelRows count={3} />}
            </>
          ) : (
            <InsetCard>
              {(projects ?? []).map((item) => (
                <InsetRow key={item.id} icon={FolderOpen} title={item.name} titleLines={1} chevron onPress={() => setProject(item)} />
              ))}
            </InsetCard>
          )}
        </ScrollView>
      </Sheet>
    </>
  );
}

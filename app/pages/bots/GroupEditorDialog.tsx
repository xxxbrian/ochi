import { Text, View, effect, signal, token, untracked } from "nsh";
import { Button as BaseButton, Input as BaseInput } from "nsh/base";
import { t } from "nsh/i18n";
import { lookMetrics } from "../../lib/state";
import { plainPreview } from "../../shell/NativeSidebarChrome";
import { BotAvatar, CheckboxControl, GroupAvatar, Icon, InputField, sectionDividerClass } from "../../ui";
import { groupMemberIds, saveGroup, type BotDto, type BotGroupDto } from "./api";
import { nativeBotUI } from "./BotPanelFrame";
import { FormDialog, attempt, hapticLight } from "./kit";

export const GROUP_MIN_MEMBERS = 2;
export const GROUP_MAX_MEMBERS = 10;

export interface GroupEditorProps {
  open: boolean;
  /** Group to edit; `null` creates a new one. */
  group: BotGroupDto | null;
  /** Active Bots that can join the group. */
  bots: readonly BotDto[];
  onClose: () => void;
  onSaved: (group: BotGroupDto) => void;
}

/** Create or edit a Bot group: live preview, name and 2 to 10 Bot members. */
export function GroupEditorDialog(props: GroupEditorProps) {
  const name = signal("");
  const filter = signal("");
  const picked = signal<Record<string, boolean>>({});
  const saving = signal(false);
  const error = signal<string | null>(null);

  effect(() => {
    if (!props.open) return;
    untracked(() => {
      name.set(props.group?.name ?? "");
      filter.set("");
      const chosen: Record<string, boolean> = {};
      for (const id of props.group ? groupMemberIds(props.group) : []) chosen[id] = true;
      picked.set(chosen);
      error.set(null);
    });
  });

  const chosenBots = () => props.bots.filter((bot) => picked()[bot.id]);
  const memberIds = () => chosenBots().map((bot) => bot.id);
  const count = () => memberIds().length;
  const visibleBots = () => {
    const query = filter().trim().toLowerCase();
    if (!query) return props.bots;
    return props.bots.filter(
      (bot) =>
        bot.name.toLowerCase().includes(query) ||
        (bot.description ?? "").toLowerCase().includes(query),
    );
  };
  const valid = () => name().trim().length > 0 && count() >= GROUP_MIN_MEMBERS && count() <= GROUP_MAX_MEMBERS;

  const save = async () => {
    if (!valid()) {
      error.set(t("groups.minimum"));
      return;
    }
    const saved = await attempt({ busy: saving, error }, () => saveGroup(props.group?.id ?? null, name(), memberIds(), props.group?.version));
    if (saved) {
      props.onSaved(saved);
      props.onClose();
    }
  };

  return (
    <FormDialog
      nativeSheet
      open={props.open}
      title={props.group ? t("groups.edit") : t("groups.new")}
      saving={saving()}
      saveDisabled={!valid()}
      saveLabel={props.group ? t("common.save") : t("groups.create")}
      error={error()}
      onSave={() => void save()}
      onClose={props.onClose}
    >
      <View class="items-center gap-3 pt-1">
        <If
          when={chosenBots().length > 0}
          else={
            <View
              class="items-center justify-center rounded-full border border-dashed border-line-strong bg-sunken"
              style={{ width: nativeBotUI ? 72 : 84, height: nativeBotUI ? 72 : 84 }}
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
            >
              <Icon name="users" size={26} tone="subtle" />
            </View>
          }
        >
          <GroupAvatar
            members={chosenBots().map((bot) => ({ id: bot.id, name: bot.name, avatar: bot.avatar }))}
            size={nativeBotUI ? 72 : 84}
          />
        </If>

        <If
          when={nativeBotUI}
          else={
            <InputField
              class="w-full max-w-[320px]"
              inputClass="text-center text-[17px] font-semibold"
              accessibilityLabel={t("groups.name")}
              placeholder={t("groups.name")}
              value={name()}
              autoFocus
              maxLength={80}
              onChange={({ value }) => name.set(value)}
            />
          }
        >
          <BaseInput
            class="w-full max-w-[320px] min-h-[44px] py-1.5 text-center font-semibold text-foreground bg-transparent border-0"
            style={{
              fontSize: Math.round(lookMetrics().fontSize.prose * 1.25),
              placeholderColor: token("subtle"),
            }}
            accessibilityLabel={t("groups.name")}
            placeholder={t("groups.name")}
            value={name()}
            autoFocus
            maxLength={80}
            onChange={({ value }) => name.set(value)}
          />
        </If>
      </View>

      <View class="gap-2">
        <View class="flex-row items-center justify-between">
          <Text class="text-xs font-medium text-ink-2">{t("groups.membersCount", { count: count() })}</Text>
          <Text class="text-xs text-muted-foreground">{t("groups.chooseMembers")}</Text>
        </View>

        <If when={props.bots.length > 6}>
          <InputField
            leadingIcon="search"
            accessibilityLabel={t("bots.filterBots")}
            placeholder={t("bots.filterBots")}
            value={filter()}
            onChange={({ value }) => filter.set(value)}
          />
        </If>

        <If
          when={props.bots.length >= GROUP_MIN_MEMBERS}
          else={<Text class="text-xs text-muted-foreground py-2">{t("groups.needTwoBots")}</Text>}
        >
          <View class={`${nativeBotUI ? "bg-raised " : ""}rounded-(--radius-panel) border border-border overflow-hidden`}>
            <Each of={visibleBots()} key={(bot) => bot.id}>
              {(bot) => {
                const isSelected = () => Boolean(picked()[bot().id]);
                const isFull = () => !isSelected() && count() >= GROUP_MAX_MEMBERS;
                return nativeBotUI ? (
                  <BaseButton
                    role="checkbox"
                    accessibilityLabel={bot().name}
                    accessibilityState={{ checked: isSelected(), disabled: isFull() }}
                    disabled={isFull()}
                    onPress={() => {
                      hapticLight();
                      picked.update((prev) => ({ ...prev, [bot().id]: !prev[bot().id] }));
                    }}
                    class={`min-h-[56px] flex-row items-center gap-3 px-4 py-2.5 ${sectionDividerClass} ${
                      isFull() ? "opacity-45" : "active:bg-hover"
                    }`}
                  >
                    <BotAvatar botId={bot().id} avatar={bot().avatar} size={36} mood="static" />
                    <View class="flex-1 min-w-0 gap-0.5">
                      <Text class="text-[15px] font-medium text-foreground truncate" style={{ numberOfLines: 1 }}>
                        {bot().name}
                      </Text>
                      <If when={plainPreview(bot().description)}>
                        {(desc) => (
                          <Text class="text-xs text-muted-foreground line-clamp-1" style={{ numberOfLines: 1 }}>
                            {desc()}
                          </Text>
                        )}
                      </If>
                    </View>
                    <View
                      class={`w-[22px] h-[22px] rounded-(--radius-pill) items-center justify-center border-[1.5px] ${
                        isSelected() ? "bg-primary border-primary" : "border-line-strong bg-transparent"
                      }`}
                    >
                      <If when={isSelected()}>
                        <Icon name="check" size={13} tone="primaryForeground" strokeWidth={2.5} />
                      </If>
                    </View>
                  </BaseButton>
                ) : (
                  <View class={`flex-row items-center gap-2.5 px-3 py-2 ${sectionDividerClass}`}>
                    <BotAvatar botId={bot().id} avatar={bot().avatar} size={28} mood="static" />
                    <View class="flex-1 min-w-0 gap-0.5">
                      <CheckboxControl
                        checked={isSelected()}
                        disabled={isFull()}
                        label={bot().name}
                        onChange={(checked) => picked.update((prev) => ({ ...prev, [bot().id]: checked }))}
                      />
                      <If when={bot().description}>
                        {(desc) => (
                          <Text class="text-xs text-muted-foreground line-clamp-1 pl-6">{desc()}</Text>
                        )}
                      </If>
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>
      </View>
    </FormDialog>
  );
}

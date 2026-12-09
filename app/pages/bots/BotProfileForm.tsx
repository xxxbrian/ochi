import { Text, View, effect, signal, token, untracked, type Signal } from "nsh";
import { Button as BaseButton, Input as BaseInput } from "nsh/base";
import { t } from "nsh/i18n";
import { lookMetrics } from "../../lib/state";
import { nativeHairline } from "../../shell/NativeSidebarChrome";
import { BotAvatar, Icon, InputField } from "../../ui";
import { avatarCatalog, resolveAvatar, type BotProfile } from "./api";
import { nativeBotUI } from "./BotPanelFrame";
import { botBodyColor, botEyeColor, hapticLight } from "./kit";

/** A placeholder id for previews of a Bot that does not exist yet. */
const PREVIEW_BOT_ID = "00000000-0000-4000-8000-000000000000";

export interface ProfileState {
  name: Signal<string>;
  description: Signal<string>;
  instructions: Signal<string>;
  /** `"shape:color"`. */
  avatar: Signal<string>;
  value: () => BotProfile;
  reset: (initial?: Partial<BotProfile>, botId?: string) => void;
}

function pickRandom<T>(items: readonly T[], fallback: T): T {
  if (items.length === 0) return fallback;
  return items[Math.floor(Math.random() * items.length)] ?? fallback;
}

function initialAvatar(initial?: Partial<BotProfile>, botId?: string): string {
  if (initial?.avatar) return initial.avatar;
  if (botId) {
    const resolved = resolveAvatar(botId, null);
    return `${resolved.shape}:${resolved.color}`;
  }
  const catalog = avatarCatalog();
  const nonWhite = catalog.colors.filter((color) => color !== "white");
  const colors = nonWhite.length > 0 ? nonWhite : catalog.colors;
  return `${pickRandom(catalog.shapes, "orb")}:${pickRandom(colors, "blue")}`;
}

/** Form state owned by the dialog or panel that edits a Bot profile. */
export function createProfileState(initial?: Partial<BotProfile>, botId?: string): ProfileState {
  const name = signal(initial?.name ?? "");
  const description = signal(initial?.description ?? "");
  const instructions = signal(initial?.instructions ?? "");
  const avatar = signal(initialAvatar(initial, botId));
  return {
    name,
    description,
    instructions,
    avatar,
    value: () => ({
      name: name(),
      description: description(),
      instructions: instructions(),
      avatar: avatar(),
    }),
    reset: (next, id) => {
      name.set(next?.name ?? "");
      description.set(next?.description ?? "");
      instructions.set(next?.instructions ?? "");
      avatar.set(initialAvatar(next, id));
    },
  };
}

export interface AvatarPickerProps {
  botId?: string;
  value: string;
  onChange: (value: string) => void;
}

/** Shape-and-color choice backed by `OchiInfo.botAvatarCatalog()`. */
export function AvatarPicker(props: AvatarPickerProps) {
  const catalog = avatarCatalog();
  const width = signal(360);
  const gap = nativeBotUI ? 8 : 4;
  const cellSize = () => Math.max(32, Math.floor((width() - gap * 7) / 8));
  const current = () => {
    const [shape = "orb", color = "blue"] = props.value.split(":");
    return { shape, color };
  };

  return (
    <View class="gap-3">
      <View class="gap-1.5">
        <Text class="text-xs font-medium text-ink-2">{t("bots.shape")}</Text>
        <View
          class="flex-row flex-wrap"
          style={{ gap }}
          onLayout={({ bounds }) => {
            if (bounds.size.width > 0) width.set(bounds.size.width);
          }}
        >
          {catalog.shapes.map((shape, index) => {
            const selected = current().shape === shape;
            return (
                <BaseButton
                  role="radio"
                  selected={selected}
                  accessibilityState={{ checked: selected }}
                  accessibilityLabel={t("bots.shapeN", { n: index + 1 })}
                  onPress={() => {
                    hapticLight();
                    props.onChange(`${shape}:${current().color}`);
                  }}
                  style={
                    nativeBotUI
                      ? {
                          width: cellSize(),
                          height: cellSize(),
                          borderRadius: lookMetrics().radius.md,
                          borderWidth: nativeHairline(),
                          borderColor: selected ? token("foreground") : token("border"),
                          backgroundColor: selected ? token("active") : token("raised"),
                        }
                      : {
                          width: cellSize(),
                          height: cellSize(),
                          borderRadius: lookMetrics().radius.lg,
                        }
                  }
                  class={
                    nativeBotUI
                      ? "items-center justify-center transition-colors"
                      : `items-center justify-center transition-colors ${
                          selected
                            ? "border-2 border-foreground bg-active"
                            : "border border-border bg-sunken hover:bg-hover"
                        }`
                  }
                >
                  <BotAvatar
                    botId={props.botId ?? PREVIEW_BOT_ID}
                    avatar={`${shape}:${current().color}`}
                    size={nativeBotUI ? Math.min(30, cellSize() - 10) : Math.min(30, Math.round(cellSize() * 0.72))}
                    mood="static"
                  />
                </BaseButton>
            );
          })}
        </View>
      </View>

      <View class="gap-1.5">
        <Text class="text-xs font-medium text-ink-2">{t("bots.color")}</Text>
        <View class="flex-row flex-wrap" style={{ gap: nativeBotUI ? 10 : 8 }}>
          {catalog.colors.map((color) => {
            const selected = current().color === color;
            return nativeBotUI ? (
              <BaseButton
                role="radio"
                selected={selected}
                accessibilityState={{ checked: selected }}
                accessibilityLabel={t(`bots.colors.${color}` as "bots.colors.blue")}
                hitSlop={4}
                onPress={() => {
                  hapticLight();
                  props.onChange(`${current().shape}:${color}`);
                }}
                style={{
                  padding: 2,
                  borderWidth: 2,
                  borderRadius: lookMetrics().radius.pill,
                  borderColor: selected ? token("foreground") : "transparent",
                }}
              >
                <View
                  style={{
                    width: 26,
                    height: 26,
                    borderRadius: lookMetrics().radius.pill,
                    backgroundColor: botBodyColor(color),
                    borderWidth: nativeHairline(),
                    borderColor: token("line-strong"),
                  }}
                />
              </BaseButton>
            ) : (
              <BaseButton
                selected={selected}
                accessibilityLabel={t(`bots.colors.${color}` as "bots.colors.blue")}
                onPress={() => {
                  hapticLight();
                  props.onChange(`${current().shape}:${color}`);
                }}
                class={`w-7 h-7 items-center justify-center rounded-(--radius-pill) border-2 transition-colors ${
                  selected ? "border-foreground" : "border-line-strong"
                }`}
                style={{ backgroundColor: botBodyColor(color) }}
              >
                <If when={selected}>
                  <Icon name="check" size={14} color={botEyeColor(color)} strokeWidth={2.5} />
                </If>
              </BaseButton>
            );
          })}
        </View>
      </View>
    </View>
  );
}

export interface BotProfileFormProps {
  state: ProfileState;
  /** Existing Bot id; omitted while creating. */
  botId?: string;
  autoFocus?: boolean;
}

/** Name, responsibilities, instructions and avatar of a Bot. */
export function BotProfileForm(props: BotProfileFormProps) {
  const showInstructions = signal(Boolean(props.state.instructions()));
  let lastBotId = props.botId;
  effect(() => {
    if (props.botId === lastBotId) return;
    lastBotId = props.botId;
    untracked(() => showInstructions.set(Boolean(props.state.instructions())));
  });
  return (
    <View class={nativeBotUI ? "gap-5" : "gap-3.5"}>
      <View class="items-center gap-3">
        <BotAvatar
          botId={props.botId ?? PREVIEW_BOT_ID}
          avatar={props.state.avatar()}
          size={nativeBotUI ? 96 : 72}
          mood="idle"
        />
        <If
          when={nativeBotUI}
          else={
            <InputField
              class="w-full max-w-[320px]"
              inputClass="text-center text-[19px] font-semibold"
              accessibilityLabel={t("common.name")}
              placeholder={t("bots.namePlaceholder")}
              value={props.state.name()}
              autoFocus={props.autoFocus && !props.botId}
              maxLength={80}
              onChange={({ value }) => props.state.name.set(value)}
            />
          }
        >
          <BaseInput
            class="w-full max-w-[320px] min-h-[44px] py-1.5 text-center font-semibold text-foreground bg-transparent border-0"
            style={{
              fontSize: Math.round(lookMetrics().fontSize.prose * 1.35),
              placeholderColor: token("subtle"),
            }}
            accessibilityLabel={t("common.name")}
            placeholder={t("bots.namePlaceholder")}
            value={props.state.name()}
            autoFocus={props.autoFocus && !props.botId}
            maxLength={80}
            returnKeyType="next"
            onChange={({ value }) => props.state.name.set(value)}
          />
        </If>
      </View>
      <AvatarPicker
        botId={props.botId}
        value={props.state.avatar()}
        onChange={(value) => props.state.avatar.set(value)}
      />
      <InputField
        multiline
        label={t("bots.responsibilityPrompt")}
        accessibilityLabel={t("bots.description")}
        placeholder={t("bots.responsibilityPlaceholder")}
        description={t("bots.responsibilityHint")}
        value={props.state.description()}
        maxLength={1000}
        inputClass={nativeBotUI ? "min-h-[96px]" : "min-h-[56px]"}
        onChange={({ value }) => props.state.description.set(value)}
      />
      <View class="gap-2">
        <BaseButton
          accessibilityState={{ expanded: showInstructions() }}
          class="flex-row items-center gap-1.5 self-start min-h-[32px]"
          onPress={() => showInstructions.update((show) => !show)}
        >
          <Icon name={showInstructions() ? "chevron-down" : "chevron-right"} size={15} tone="muted" />
          <Text class="text-xs font-medium text-muted-foreground">{t("bots.instructionsOptional")}</Text>
        </BaseButton>
        <If when={showInstructions()}>
          <InputField
            multiline
            accessibilityLabel={t("bots.instructions")}
            placeholder={t("bots.instructionsPlaceholder")}
            value={props.state.instructions()}
            maxLength={32000}
            inputClass={nativeBotUI ? "min-h-[140px]" : "min-h-[96px]"}
            onChange={({ value }) => props.state.instructions.set(value)}
          />
        </If>
      </View>
    </View>
  );
}

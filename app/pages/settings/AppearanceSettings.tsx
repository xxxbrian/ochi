import { Canvas, Path2D, Text, View, colorScheme, token, windowSize, type CanvasRenderingContext2D, type JSX } from "nsh";
import { Button as BaseButton, Slider, Tab, Tabs } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import tokens from "../../../shared/design/tokens.native.json";
import { canvasMode, setCanvasMode } from "../../lib/displayPreferences";
import { activeLook, preferences, updateUiPreferences, type ClientUiPreferencesDto } from "../../lib/state";
import { nativeHairline } from "../../shell/NativeSidebarChrome";
import { legacyPalette, type AppearanceMode, type LookStyle } from "../../theme/looks";
import { Icon, SegmentedControl } from "../../ui";
import { Row, SettingsPresentation, Section, SettingsSwitch, nativeSettings, nativeSettingsSpace, nativeSettingsText, settingsMotionReduced } from "./kit";

const TEXT_STEPS = [85, 90, 95, 100, 105, 110, 115, 120, 125] as const;
const modes = ["system", "light", "dark"] as const;
type Tone = "light" | "dark";
type CanvasMode = "paper" | "flat";
type Density = "compact" | "default" | "comfortable";

function miniature(ctx: CanvasRenderingContext2D, width: number, height: number, tone: Tone, look: LookStyle, paper: boolean) {
  const { colors, radius } = tokens.palettes[tone][look];
  const rect = (fill: string, x: number, y: number, w: number, h: number) => {
    ctx.fillStyle = fill;
    ctx.fillRect(x, y, w, h);
  };
  const rounded = (fill: string, x: number, y: number, w: number, h: number, r: number, line?: string) => {
    const path = new Path2D();
    path.roundRect(x, y, Math.max(0, w), Math.max(0, h), r);
    ctx.fillStyle = fill;
    ctx.fill(path);
    if (line) { ctx.strokeStyle = line; ctx.lineWidth = 1; ctx.stroke(path); }
  };
  rect(paper ? colors.sidebar : colors.canvas, 0, 0, width, height);
  if (nativeSettings) {
    const split = width * 0.24;
    rect(colors.sidebar, 0, 0, split, height);
    rect(colors.line, split, 0, nativeHairline(), height);
    const main = Math.max(0, width - split - 14);
    [0.36, 0.78, 0.56].forEach((length, index) => rounded(colors.lineStrong, split + 7, 7 + index * 9, main * length, 4, radius.xs));
    rounded(colors.userFill, width - 7 - main * 0.46, 34, main * 0.46, 9, radius.sm);
    rounded(colors.field, split + 7, height - 21, main, 14, radius.md, colors.lineStrong);
    rounded(colors.accent, width - 16, height - 17, 6, 6, radius.xs);
    return;
  }
  rect(colors.sidebar, 0, 0, width * 0.25, height);
  rect(colors.line, width * 0.25, 0, 1, height);
  if (paper) rounded(colors.canvas, width * 0.27, height * 0.15, width * 0.70, height * 0.81, radius.sm, colors.line);
  else rect(colors.line, width * 0.25, height * 0.13, width * 0.75, 1);
  for (let index = 0; index < 3; index += 1) {
    rounded(index ? colors.line : colors.lineStrong, width * 0.04, height * 0.18 + 9 * index, width * 0.155, 5, 3);
  }
  rounded(colors.accentSoft, width * 0.58, height * 0.22, width * 0.34, height * 0.13, radius.sm);
  rounded(colors.lineStrong, width * 0.32, height * 0.44, width * 0.52, 5, 3);
  rounded(colors.lineStrong, width * 0.32, height * 0.44 + 10, width * 0.52, 5, 3);
  rounded(colors.accent, width * 0.32, height * 0.62, width * 0.30, 5, 3);
  rounded(colors.canvas, width * 0.31, height * 0.78, width * 0.63, height * 0.14, radius.sm, colors.line);
}

function Preview(props: { mode: AppearanceMode; look: LookStyle; paper?: boolean }) {
  return (
    <Canvas
      class="absolute inset-0"
      accessible={false}
      draw={(ctx, { width, height }) => {
        const { mode, look, paper } = props;
        miniature(ctx, width, height, mode === "system" ? "light" : mode, look, Boolean(paper));
        if (mode !== "system") return;
        ctx.save();
        const clip = new Path2D();
        if (nativeSettings) clip.rect(width / 2, 0, width / 2, height);
        else { clip.moveTo(width, 0); clip.lineTo(width, height); clip.lineTo(0, height); clip.closePath(); }
        ctx.clip(clip);
        miniature(ctx, width, height, "dark", look, Boolean(paper));
        ctx.restore();
      }}
    />
  );
}

interface Choice<T> { id: T; label: string; mode: AppearanceMode; look: LookStyle; paper?: boolean }

function PreviewChoices<T extends string>(props: { title: string; choices: readonly Choice<T>[]; value: T; onChange: (value: T) => void; first?: boolean }) {
  const palette = () => legacyPalette(activeLook());
  const choices = (
    <Each of={props.choices} key={(choice) => choice.id}>
      {(choice) => {
        const selected = () => props.value === choice().id;
        const select = () => { if (!selected()) props.onChange(choice().id); };
        const body = (
          <>
            <View class="w-full rounded-(--radius-lg) overflow-hidden bg-sunken"
              style={nativeSettings ? { height: 84 } : {
                aspectRatio: 1.6,
                boxShadow: selected()
                  ? [{ x: 0, y: 0, blur: 0, spread: 2, color: token("primary") }, { x: 0, y: 0, blur: 0, spread: 5, color: token("accent-soft-2") }]
                  : [{ x: 0, y: 0, blur: 0, spread: 1, color: token("line-strong") }],
              }}>
              <Preview mode={choice().mode} look={choice().look} paper={choice().paper} />
              {nativeSettings ? <View class="absolute inset-0 rounded-(--radius-lg)" accessible={false}
                style={{ pointerEvents: "none", borderWidth: selected() ? 2 : nativeHairline(), borderColor: selected() ? palette().colors.accent : palette().colors.lineStrong }} /> : null}
            </View>
            <View class="items-center flex-row gap-1.5">
              <Text class={`text-[13px] truncate ${selected() ? "text-foreground font-medium" : "text-muted-foreground"}`}
                style={nativeSettings ? nativeSettingsText(palette().type.ui, selected() ? "medium" : "regular") : undefined}>{choice().label}</Text>
              <If when={selected() || nativeSettings}>
                <View class={`${nativeSettings ? "size-3.5" : "absolute -right-[22px] size-4"} rounded-(--radius-pill) items-center justify-center ${selected() ? "bg-primary" : "border border-line-strong"}`}>
                  <If when={selected()}><Icon name="check" size={nativeSettings ? 9 : 10} strokeWidth={3} tone="primaryForeground" /></If>
                </View>
              </If>
            </View>
          </>
        );
        const frame = "flex-1 min-w-0 gap-2 items-center";
        return nativeSettings
          ? <BaseButton class={`${frame} ${settingsMotionReduced() ? "" : "active:scale-[0.97]"}`} style={{ gap: nativeSettingsSpace("2") }} role="radio" accessibilityState={{ checked: selected() }} accessibilityLabel={choice().label} onPress={select}>{body}</BaseButton>
          : <Tab class={`${frame} ${settingsMotionReduced() ? "" : "active:scale-[0.97] hover:-translate-y-0.5 transition-transform"}`} selected={selected()} accessibilityLabel={choice().label} onPress={select}>{body}</Tab>;
      }}
    </Each>
  );
  return (
    <View class="gap-2" style={nativeSettings ? { gap: nativeSettingsSpace("2"), marginTop: props.first ? nativeSettingsSpace("6") : 0 } : undefined}>
      <Text role="header" accessibilityLevel={3} class={`text-xs font-semibold text-muted-foreground ${nativeSettings ? "px-4" : "px-1"}`} style={nativeSettings ? nativeSettingsText(palette().type.sm, "medium") : undefined}>{props.title}</Text>
      {nativeSettings
        ? <View class="flex-row" style={{ gap: nativeSettingsSpace("3") }} role="radiogroup" accessibilityLabel={props.title}>{choices}</View>
        : <Tabs class={windowSize().width <= 672 ? "flex-row gap-2" : "flex-row gap-3"} orientation="horizontal" accessibilityLabel={props.title}>
          {choices}
          {/* Keep every tile on the shared three-column width. */}
          <If when={props.choices.length < 3}><Each of={Array.from({ length: 3 - props.choices.length }, (_, index) => index)} key={(index) => index}>{() => <View class="flex-1 min-w-0" accessible={false} />}</Each></If>
        </Tabs>}
    </View>
  );
}

export function AppearanceSettings() {
  const presentation = SettingsPresentation();
  const ui = () => preferences().ui;
  const commit = (patch: Partial<ClientUiPreferencesDto>, row?: string) => {
    updateUiPreferences(patch);
    if (nativeSettings) Haptics.selection();
    presentation?.saved?.(row);
  };
  const size = () => ui().font_scale_pct;
  const density = (): Density => ui().density;
  const themeChoices = (): Choice<AppearanceMode>[] => modes.map((id) => ({ id, label: t(!nativeSettings && id === "system" ? "settings.themeSystem" : `settings.${id}`), mode: id, look: ui().look }));
  const looks: readonly LookStyle[] = nativeSettings ? ["mono", "quiet"] : ["quiet", "mono"];
  const lookChoices = (): Choice<LookStyle>[] => looks.map((id) => ({ id, label: t(id === "mono" ? "settings.lookMono" : "settings.lookQuiet"), look: id, mode: colorScheme() }));
  const canvasChoices = (): Choice<CanvasMode>[] => (["paper", "flat"] as const).map((id) => ({ id, label: t(id === "paper" ? "settings.canvasSheet" : "settings.canvasFlat"), look: ui().look, mode: colorScheme(), paper: id === "paper" }));
  const densityOptions = (): { value: Density; label: string }[] => [
    { value: "compact", label: t("settings.densityCompact") },
    { value: "default", label: t("settings.densityCozy") },
    { value: "comfortable", label: t("settings.densityRoomy") },
  ];
  const setDensity = (next: Density) => { if (density() !== next) commit({ density: next }, "density"); };
  const densityControl = nativeSettings ? (
    <Tabs class="flex-row items-center rounded-(--radius-lg) bg-sunken p-1" orientation="horizontal"
      accessibilityLabel={t("settings.density")} indicatorClass="inset-y-1 rounded-(--radius-md) border border-border bg-raised shadow-sm">
      <Each of={densityOptions()} key={(option) => option.value}>
        {(option) => (
          <Tab class="min-h-11 flex-1 justify-center items-center" selected={density() === option().value}
            accessibilityLabel={option().label} onPress={() => setDensity(option().value)}>
            <Text class={`truncate ${density() === option().value ? "text-foreground" : "text-muted-foreground"}`}
              style={nativeSettingsText(legacyPalette(activeLook()).type.ui, density() === option().value ? "medium" : "regular")}>{option().label}</Text>
          </Tab>
        )}
      </Each>
    </Tabs>
  ) : (
    <SegmentedControl<Density>
      accessibilityLabel={t("settings.density")}
      value={density()}
      options={densityOptions()}
      onChange={setDensity}
    />
  );
  return (
    <>
      <PreviewChoices first title={t("settings.theme")} value={ui().appearance} choices={themeChoices()} onChange={(appearance) => commit({ appearance })} />
      <PreviewChoices title={t("settings.look")} value={ui().look} choices={lookChoices()} onChange={(look) => commit({ look })} />
      {nativeSettings ? null : <PreviewChoices title={t("settings.canvas")} value={canvasMode()} choices={canvasChoices()} onChange={(mode) => { setCanvasMode(mode); presentation?.saved?.(); }} />}
      <Section title={t("settings.sec.display")}>
        <Row
          feedbackKey="size"
          title={t("settings.textSize")}
          hint={t("settings.textSizeHint")}
          wide={!nativeSettings && windowSize().width <= 672}
          trailing={nativeSettings
            ? <View class="min-h-[26px] px-3 justify-center bg-hover rounded-(--radius-pill)"><Text class="text-foreground font-mono" style={{ fontSize: nativeSettingsText(legacyPalette(activeLook()).type.ui).fontSize }}>{t("settings.textSizeValue", { value: size() })}</Text></View>
            : <SizeSlider value={size()} onChange={(value) => updateUiPreferences({ font_scale_pct: value })} onChangeEnd={() => presentation?.saved?.("size")} />}
          footer={nativeSettings ? <TextSizeControl value={size()} onChange={(font_scale_pct) => commit({ font_scale_pct })} /> : undefined}
        />
        <Row feedbackKey="density" title={t("settings.density")} hint={t("settings.densityHint")} trailing={nativeSettings ? undefined : densityControl} footer={nativeSettings ? densityControl : undefined} />
        <Row
          feedbackKey="reduce"
          title={t("settings.reduceMotion")}
          hint={t("settings.reduceMotionHint")}
          trailing={<SettingsSwitch checked={ui().reduced_motion} accessibilityLabel={t("settings.reduceMotion")} onChange={(reduced_motion) => commit({ reduced_motion }, "reduce")} />}
        />
      </Section>
    </>
  );
}

function TextSizeControl(props: { value: number; onChange: (value: number) => void }) {
  const index = () => Math.max(0, Math.min(TEXT_STEPS.length - 1, Math.round((props.value - TEXT_STEPS[0]) / 5)));
  const change = (value?: number) => { if (value !== undefined && value !== props.value) props.onChange(value); };
  const stepButton = (direction: -1 | 1): JSX.Element => {
    const next = () => TEXT_STEPS[index() + direction];
    return (
      <BaseButton class="size-11 items-center justify-center rounded-(--radius-pill) bg-hover active:bg-active disabled:opacity-35"
        accessibilityLabel={t("settings.textSizeValue", { value: next() ?? props.value })} disabled={next() === undefined} onPress={() => change(next())}>
        <Icon name={direction < 0 ? "minus" : "plus"} size={18} />
      </BaseButton>
    );
  };
  return (
    <View class="flex-row items-center gap-2">
      {stepButton(-1)}
      <View class="flex-1 flex-row items-center" role="group" accessibilityLabel={t("settings.textSize")}>
        <Each of={TEXT_STEPS} key={(step) => step}>
          {(step, position) => (
            <BaseButton class="flex-1 h-11 justify-center px-[1.5px]" selected={position() === index()} accessibilityLabel={t("settings.textSizeValue", { value: step() })} onPress={() => change(step())}>
              <View class={`rounded-(--radius-xs) ${position() <= index() ? "bg-primary" : "bg-line-strong"}`} style={{ height: 6 + position() * 1.5 }} />
            </BaseButton>
          )}
        </Each>
      </View>
      {stepButton(1)}
    </View>
  );
}

function SizeSlider(props: { value: number; onChange: (value: number) => void; onChangeEnd: () => void }) {
  return (
    <View class="max-w-full flex-row items-center gap-2.5" style={{ width: windowSize().width <= 672 ? "100%" : Math.min(270, Math.max(190, (windowSize().width - 32) * 0.38)) }}>
      <Text class="text-xs font-semibold text-muted-foreground" accessible={false}>A</Text>
      <Slider
        class="flex-1 min-w-0"
        min={85} max={125} step={5}
        value={props.value}
        accessibilityLabel={t("settings.textSize")}
        trackClass="h-7 justify-center"
        indicatorClass="h-[5px] rounded-(--radius-pill) bg-active"
        rangeClass="rounded-(--radius-pill) bg-primary"
        thumbClass="size-3.5 rounded-(--radius-pill) bg-raised border border-line-strong shadow-sm"
        renderThumb={() => <Text class="absolute bottom-4 left-[-16px] w-[47px] h-6 text-center text-xs leading-6 rounded-(--radius-sm) bg-foreground text-background opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 group-data-dragging:opacity-100">{props.value}%</Text>}
        onChange={({ value }) => { if (typeof value === "number" && value !== props.value) props.onChange(value); }}
        onChangeEnd={props.onChangeEnd}
      />
      <Text class="text-lg font-semibold text-muted-foreground" accessible={false}>A</Text>
    </View>
  );
}

import { Text, View, platform } from "nsh";
import { TitleBar } from "nsh/base";
import { Window, isAvailable as desktopAvailable } from "nsh/desktop";
import { t } from "nsh/i18n";
import { ComputerViewer } from "../pages/ComputerPage";
import { Icon } from "../ui";

export interface ComputerDockContentProps {
  assistantId?: string | null;
  isPopout?: boolean;
  obscured?: boolean;
  onPopOut?: () => void;
  onClose?: () => void;
}

/**
 * Shared Computer viewport pane used in:
 * - Wide viewport side-by-side dock (50/50 split capped at 520pt)
 * - Medium viewport right overlay sheet
 * - Desktop secondary `<Window id="computer">` pop-out
 *
 * Mounts the canonical `ComputerViewer` from `app/pages/ComputerPage.tsx`
 * (`/api/v1/computer/state`, `/api/v1/computer/control`, `/computer-frame` with
 * cookie/bearer WebView bootstrap and Windows `obscured` collapse handling).
 */
export function ComputerDockContent(props: ComputerDockContentProps) {
  return (
    <View class="flex-1 bg-background">
      <If when={props.isPopout && desktopAvailable}>
        <TitleBar class="h-11 flex-row items-center gap-2 px-3 border-b border-border bg-sidebar">
          <Icon name="monitor" size={15} tone="ink2" />
          <Text class="text-[13px] font-semibold text-foreground truncate">
            {t("computer.title")}
          </Text>
        </TitleBar>
      </If>
      <ComputerViewer
        computerId={props.assistantId ?? null}
        obscured={props.obscured}
        embedded={Boolean(props.isPopout)}
        standaloneWindow={props.isPopout}
        onPopOut={props.isPopout ? undefined : props.onPopOut}
        onClose={props.isPopout ? undefined : props.onClose}
      />
    </View>
  );
}

export interface ComputerWindowHostProps {
  open: boolean;
  assistantId?: string | null;
  onClose: () => void;
}

/**
 * First-class desktop secondary `<Window id="computer">` pop-out.
 * Renders nothing on mobile/web where secondary windows are unavailable.
 */
export function ComputerWindowHost(props: ComputerWindowHostProps) {
  return (
    <If when={desktopAvailable && platform.desktop && props.open}>
      <Window
        id="computer"
        open={props.open}
        title={t("computer.title")}
        defaultSize={{ width: 960, height: 680 }}
        minSize={{ width: 520, height: 420 }}
        restoreBounds
        titleBar={{ style: "hidden", height: 44 }}
        onOpenChange={({ open }) => {
          if (!open) props.onClose();
        }}
      >
        <ComputerDockContent assistantId={props.assistantId} isPopout />
      </Window>
    </If>
  );
}

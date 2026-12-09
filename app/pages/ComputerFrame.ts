import { nativeComponent } from "nsh";

export interface ComputerFrameMessage {
  source?: string;
  type?: string;
  control?: boolean;
}

export const BrowserComputerFrame = nativeComponent<{
  target: string;
  title: string;
  presentation: { theme: "light" | "dark"; locale: string; fit: boolean; pan: boolean; fullscreen: boolean };
}, { status: ComputerFrameMessage }>("ochi.computerFrame", {
  props: ["target", "title", "presentation"],
  events: ["status"],
});

/** NSH's native bridge forwards only events from this app-owned Computer document. */
export function computerFrameBridge(target: URL): string {
  return frameScript(target, `
    window.ReactNativeWebView = {
      postMessage(message) { window.nsh?.postMessage(message); }
    };
    return true;
  `);
}

function frameScript(target: URL, body: string): string {
  return `(() => {
    if (location.origin !== ${JSON.stringify(target.origin)} || location.pathname !== "/computer-frame" ||
        location.search !== ${JSON.stringify(target.search)}) return false;
    ${body}
  })()`;
}

export function hasComputerViewControls(target: URL): string {
  return frameScript(target, "return Boolean(window.ochiNshView);");
}

export function configureComputerView(target: URL, fit: boolean, pan: boolean, fullscreen: boolean): string {
  return frameScript(target, `return window.ochiNshView?.configure(${fit}, ${pan}, ${fullscreen}) === true;`);
}

export function focusComputerKeyboard(target: URL): string {
  return frameScript(target, "return window.ochiNshView?.focus() === true;");
}

export function localizeComputerFrame(target: URL, theme: "light" | "dark", locale: string): string {
  return frameScript(target, `window.ochiNshView?.localize(${JSON.stringify(theme)}, ${JSON.stringify(locale)});`);
}

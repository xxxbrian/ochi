import { Storage, platform, signal } from "nsh";
import { logFailure } from "./log";

type CanvasMode = "paper" | "flat";
type SendKey = "enter" | "mod";

const CANVAS_KEY = "assistant.canvas.v1";
const SEND_KEY = "assistant.sendkey.v1";
const canvas = signal<CanvasMode>("paper");
const send = signal<SendKey>("enter");

export const isNativeMobile = platform.os === "ios" || platform.os === "android";
export const canvasMode = () => canvas();
export const sendKey = () => send();

export async function hydrateDisplayPreferences(): Promise<void> {
  if (isNativeMobile) return;

  const [storedCanvas, storedSend] = await Promise.allSettled([
    Storage.getItem(CANVAS_KEY),
    Storage.getItem(SEND_KEY),
  ]);
  if (storedCanvas.status === "fulfilled" && storedCanvas.value === "flat") canvas.set("flat");
  if (storedSend.status === "fulfilled" && storedSend.value === "mod") send.set("mod");
}

export function setCanvasMode(mode: CanvasMode): void {
  canvas.set(mode);
  void Storage.setItem(CANVAS_KEY, mode).catch(logFailure("Saving the canvas mode"));
}

export function setSendKey(mode: SendKey): void {
  send.set(mode);
  void Storage.setItem(SEND_KEY, mode).catch(logFailure("Saving the send key"));
}

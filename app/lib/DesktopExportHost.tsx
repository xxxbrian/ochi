import { cleanup, platform } from "nsh";
import { DesktopExport, type DesktopExportRef, type ExportDestination } from "ochi/core";

export const desktopSave = platform.os === "windows" || platform.os === "linux";

let dialog: DesktopExportRef | undefined;

export function DesktopExportHost() {
  if (!desktopSave) return null;
  cleanup(() => { dialog = undefined; });
  return <DesktopExport ref={(ref) => { dialog = ref; }} />;
}

/** Checks ownership again after the dialog, before handing the file to Rust. */
export async function saveDesktopExport(
  filename: string,
  contents: string | Uint8Array,
  ensureOwner: () => void,
): Promise<boolean> {
  const bridge = dialog;
  if (!bridge) throw new Error("Save dialog unavailable");
  ensureOwner();
  const destination = await new Promise<ExportDestination | null>((resolve, reject) => {
    void bridge.choose(filename, (picked, failed) => {
      if (failed) reject(new Error("Save dialog unavailable"));
      else resolve(picked);
    }).catch(reject);
  });
  if (!destination) return false;
  try {
    if (dialog !== bridge) return false;
    const bytes = typeof contents === "string" ? new TextEncoder().encode(contents) : contents;
    ensureOwner();
    destination.write(bytes);
    return true;
  } finally {
    destination.dispose();
  }
}

import { Clipboard, signal } from "nsh";
import { t } from "nsh/i18n";
import { transport } from "../../lib/state";
import { DocumentViewer, ImageGallery, toast, type DocumentArtifact, type MediaPhoto } from "../../ui";
import type { ArtifactViewDto } from "../SessionChatTypes";

export function resolveArtifactUrl(url: string): string {
  return /^(https?|data|blob):/.test(url) ? url : transport.url(url);
}

export function toMediaPhotos(items: readonly ArtifactViewDto[]): MediaPhoto[] {
  return items
    .filter((a) => a.kind === "image")
    .map((a) => ({ id: a.id, url: resolveArtifactUrl(a.url), name: a.name }));
}

export function toDocArtifacts(items: readonly ArtifactViewDto[]): DocumentArtifact[] {
  return items
    .filter((a) => a.kind !== "image")
    .map((a) => ({
      id: a.id,
      name: a.name,
      mime_type: a.mime_type,
      kind: a.kind,
      type_label: a.type_label,
      size_label: a.size_label,
      url: resolveArtifactUrl(a.url),
      version: a.version,
    }));
}

export async function copyMessage(text: string): Promise<void> {
  try {
    await Clipboard.writeText(text);
    toast({ title: t("chat.message.copied"), durationMs: 1600 });
  } catch {
    toast({ title: t("admin.copyFailed"), tone: "warning" });
  }
}

const TEXT_KINDS = new Set(["code", "markdown", "csv", "html", "svg"]);

/** The image gallery and document viewer a conversation opens its files in. */
export function createMediaViewers() {
  const gallery = signal<{ photos: MediaPhoto[]; index: number }>({ photos: [], index: 0 });
  const galleryOpen = signal(false);
  const documentOpen = signal(false);
  const artifact = signal<DocumentArtifact | null>(null);
  const versions = signal<DocumentArtifact[]>([]);

  const openGallery = (photos: MediaPhoto[], index: number) => {
    gallery.set({ photos, index });
    galleryOpen.set(true);
  };

  const openDocument = async (doc: DocumentArtifact, all?: readonly DocumentArtifact[]) => {
    versions.set(all ? [...all] : [doc]);
    artifact.set(doc);
    documentOpen.set(true);
    if (!TEXT_KINDS.has(doc.kind ?? "") || typeof doc.content === "string") return;
    try {
      const { bytes } = await transport.downloadBytes(doc.url);
      artifact.set({ ...doc, content: new TextDecoder().decode(bytes) });
    } catch {
      toast({ title: t("files.loadError"), tone: "warning" });
    }
  };

  const Viewers = () => (
    <>
      <ImageGallery
        open={galleryOpen()}
        photos={gallery().photos}
        initialIndex={gallery().index}
        onClose={() => galleryOpen.set(false)}
      />
      <DocumentViewer
        open={documentOpen()}
        artifact={artifact()}
        versions={versions()}
        onSelectVersion={(version) => void openDocument(version, versions())}
        onClose={() => documentOpen.set(false)}
      />
    </>
  );

  return { openGallery, openDocument, Viewers };
}

import {
  isSameOrigin as sharedIsSameOrigin,
  sizeText as sharedSizeText,
  sortRows as sharedSortRows,
  type SortState,
} from "../../../shared/files";
import { getLocale, t } from "./i18n";

export {
  clipText,
  downloadUrl,
  fileExtension,
  fileKind,
  fileLanguage,
  fileTypeLabel,
  imageRatio,
  isRasterImage,
  MAX_HIGHLIGHT_CHARS,
  MAX_LINES,
  MAX_TEXT_CHARS,
  nextSort,
  numericColumns,
  opensInDock,
  parseDelimited,
  splitLines,
  versionsOf,
  type FileKind,
  type SortState,
} from "../../../shared/files";

export function sizeText(size: number): string {
  return sharedSizeText(size, getLocale());
}

/** Bytes are private: only same-origin URLs are fetched, always with the session cookie and never a bearer header. */
export function isSameOrigin(
  url: string,
  base = typeof window === "undefined" ? "http://localhost/" : window.location.href,
): boolean {
  return sharedIsSameOrigin(url, base);
}

export async function fetchPrivate(url: string, signal?: AbortSignal) {
  if (!isSameOrigin(url)) throw new Error(t("file.loadError"));
  const response = await fetch(url, {
    credentials: "include",
    headers: { "Accept-Language": getLocale() },
    signal,
  });
  if (!response.ok) throw new Error(t("file.loadError"));
  return response;
}

export function sortRows(rows: string[][], sort: SortState, numbers: boolean[]): string[][] {
  return sharedSortRows(rows, sort, numbers, getLocale());
}

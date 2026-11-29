import { t, useI18n } from "../lib/i18n";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View, type ViewInstance } from "react-native";
import { Image } from "expo-image";
import Animated, { cancelAnimation, useAnimatedStyle, useSharedValue, withDelay, withTiming } from "react-native-reanimated";
import { FileArchive, FileCode, FileImage, FileSpreadsheet, FileText, X } from "lucide-react-native";
import { fileKind, fileTypeLabel, imageRatio, isRasterImage, sizeText, versionsOf, type FileKind } from "../../../shared/files";
import { imageSource } from "../lib/api";
import { useReducedMotion } from "../lib/reducedMotion";
import { resolveTheme, type ResolvedTheme } from "../lib/theme";
import type { Artifact } from "../lib/types";
import { useTheme } from "../providers/AppProvider";
import { ActionIcon } from "./ScreenChrome";
import { ImageViewer, measureImageOrigin, type ImageOrigin, type ImageRect } from "./ImageViewer";
import { DocumentViewer } from "./DocumentViewer";
import { Skeleton } from "./ZoomImage";
import { fileType } from "./artifactFiles";
export { fileSize, fileType } from "./artifactFiles";

/** Same budget as Web: one to four tiles, then the fourth carries a "+N" count. */
const MAX_TILES = 4;
/** A file produced moments ago keeps a ring around it for this long. */
const FRESH_MS = 8000;
const GAP = 3;

const tileIcons: Record<FileKind, typeof FileText> = {
  code: FileCode,
  html: FileCode,
  svg: FileCode,
  markdown: FileText,
  pdf: FileText,
  csv: FileSpreadsheet,
  image: FileImage,
  binary: FileArchive,
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

type Selection = {
  file: Artifact;
  images?: Artifact[];
  index?: number;
  origin?: ImageOrigin;
  versions?: Artifact[];
};

export const ArtifactCards = memo(function ArtifactCards({
  files,
  compact = false,
  onRemove,
}: {
  files?: Artifact[];
  compact?: boolean;
  onRemove?: (id: string) => void;
}) {
  useI18n();
  const { resolvedTheme: theme } = useTheme();
  const [selected, setSelected] = useState<Selection | null>(null);
  const [imageTransitionActive, setImageTransitionActive] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const compactThumbs = useRef<(ViewInstance | null)[]>([]);
  const { gallery, rest } = useMemo(() => {
    const list = files ?? [];
    const images = list.filter(isRasterImage);
    if (compact) return { gallery: images, rest: list };
    // Saving the same workspace file again creates a new version; the card list shows only the latest.
    const others = list.filter((file) => !isRasterImage(file));
    return { gallery: images, rest: others.filter((file) => !file.source_path || versionsOf(file, others)[0]?.id === file.id) };
  }, [files, compact]);
  if (!files?.length) return null;
  const openImage = (index: number, origin?: ImageOrigin) => {
    const file = gallery[index];
    if (!file) return;
    setActiveIndex(index);
    setSelected({ file, images: gallery, index, origin });
  };
  const hiddenIndex = imageTransitionActive && selected?.images ? activeIndex : -1;
  return (
    <>
      <View style={[styles.files, compact && styles.compactFiles]}>
        {!compact && gallery.length > 0 && <ImageGrid images={gallery} theme={theme} hiddenIndex={hiddenIndex} onOpen={openImage} />}
        {rest.map((file) => {
          if (compact && isRasterImage(file)) {
            const index = gallery.indexOf(file);
            return (
              <ImageThumbnail
                key={file.id}
                file={file}
                theme={theme}
                hidden={hiddenIndex === index}
                setThumbRef={(node) => { compactThumbs.current[index] = node; }}
                onPress={(origin) => openImage(index, origin ? {
                  ...origin,
                  measureAt: (targetIndex, done) => {
                    const node = compactThumbs.current[targetIndex];
                    if (!node) { done(null); return; }
                    node.measureInWindow((x, y, width, height) => done(width > 0 && height > 0 ? { x, y, width, height, radius: theme.radius.lg } : null));
                  },
                } : undefined)}
                onRemove={onRemove}
              />
            );
          }
          const versions = compact ? undefined : versionsOf(file, rest);
          return (
            <FileCard
              key={file.id}
              file={file}
              theme={theme}
              compact={compact}
              versions={versions && versions.length > 1 ? versions : undefined}
              onOpen={() => setSelected({ file, versions: versions && versions.length > 1 ? versions : undefined })}
              onRemove={onRemove}
            />
          );
        })}
      </View>
      {selected && (
        <ArtifactViewer
          file={selected.file}
          images={selected.images}
          initialIndex={selected.index}
          versions={selected.versions}
          origin={selected.origin}
          onClose={() => setSelected(null)}
          onTransitionActive={setImageTransitionActive}
          onIndexChange={setActiveIndex}
        />
      )}
    </>
  );
});

/** Accent ring around a card that appeared within the last few seconds; it fades out once that window passes. */
function FreshRing({ created, theme }: { created: string; theme: ResolvedTheme }) {
  const reducedMotion = useReducedMotion();
  const [remaining] = useState(() => {
    const age = Date.now() - Date.parse(created);
    return Number.isFinite(age) ? clamp(FRESH_MS - age, 0, FRESH_MS) : 0;
  });
  const opacity = useSharedValue(1);
  const duration = reducedMotion ? 0 : theme.motion.slow;
  useEffect(() => {
    if (remaining <= 0) return;
    opacity.value = withDelay(remaining, withTiming(0, { duration }));
    return () => cancelAnimation(opacity);
  }, [remaining, duration, opacity]);
  const style = useAnimatedStyle(() => ({ opacity: opacity.value }));
  if (remaining <= 0) return null;
  return <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.ring, { borderColor: theme.colors.accentRing, borderRadius: theme.radius.lg }, style]} />;
}

function newest(files: Artifact[]) {
  return files.reduce((latest, file) => (Date.parse(file.created_at) > Date.parse(latest) ? file.created_at : latest), files[0]?.created_at ?? "");
}

function FileTile({ kind, theme }: { kind: FileKind; theme: ResolvedTheme }) {
  const tile = theme.fileTiles[kind];
  const Icon = tileIcons[kind];
  return (
    <View style={[styles.tile, { backgroundColor: tile.fill, borderColor: tile.border, borderRadius: theme.radius.md }]}>
      <Icon size={18} color={tile.ink} strokeWidth={1.7} />
    </View>
  );
}

function FileCard({ file, theme, compact, versions, onOpen, onRemove }: {
  file: Artifact; theme: ResolvedTheme; compact: boolean; versions?: Artifact[]; onOpen: () => void; onRemove?: (id: string) => void;
}) {
  const version = file.version ?? 0;
  const meta = [fileTypeLabel(file), sizeText(file.size), versions || version > 1 ? `v${version || versions?.length}` : ""].filter(Boolean).join(" · ");
  return (
    <View style={[styles.card, { backgroundColor: theme.colors.raised, borderColor: theme.colors.line, borderRadius: theme.radius.lg }, compact && styles.compactCard]}>
      <Pressable style={styles.cardOpen} onPress={onOpen} accessibilityRole="button" accessibilityLabel={t("file.openNamed", { name: file.name })}>
        <FileTile kind={fileKind(file)} theme={theme} />
        <View style={styles.cardText}>
          <Text numberOfLines={1} style={{ fontFamily: theme.uiFonts.medium, fontSize: theme.scaledType.ui, color: theme.colors.ink }}>{file.name}</Text>
          <Text numberOfLines={1} style={{ fontFamily: theme.fonts.monoRegular, fontSize: theme.scaledType.xs, color: theme.colors.muted }}>{meta}</Text>
        </View>
      </Pressable>
      {onRemove && (
        <ActionIcon icon={X} size={16} label={t("file.removeNamed", { name: file.name })} onPress={() => onRemove(file.id)} />
      )}
      <FreshRing created={file.created_at} theme={theme} />
    </View>
  );
}

function ImageThumbnail({ file, theme, hidden, setThumbRef, onPress, onRemove }: {
  file: Artifact; theme: ResolvedTheme; hidden?: boolean;
  setThumbRef?: (node: ViewInstance | null) => void;
  onPress: (origin?: ImageOrigin) => void; onRemove?: (id: string) => void;
}) {
  const reducedMotion = useReducedMotion();
  const view = useRef<ViewInstance>(null);
  const [ratio, setRatio] = useState<number>();
  const [loaded, setLoaded] = useState(false);
  return (
    <View style={[styles.thumbnail, { backgroundColor: theme.colors.sunken, borderRadius: theme.radius.lg }]}>
      <Pressable ref={(node) => { view.current = node; setThumbRef?.(node); }} collapsable={false} accessibilityRole="imagebutton" accessibilityLabel={t("file.viewNamed", { name: file.name })} onPress={() => measureImageOrigin(view.current, theme.radius.lg, onPress, ratio)} style={styles.fill}>
        <Image
          source={imageSource(file)}
          contentFit="cover"
          recyclingKey={file.id}
          transition={reducedMotion ? 0 : theme.motion.fast}
          onLoad={(event) => { setLoaded(true); const { width, height } = event.source; if (width > 0 && height > 0) setRatio(width / height); }}
          onError={() => setLoaded(true)}
          style={[styles.fill, { opacity: hidden ? 0 : 1 }]}
        />
        {!loaded && <Skeleton style={StyleSheet.absoluteFill} />}
      </Pressable>
      {onRemove && <ActionIcon icon={X} size={13} label={t("file.removeNamed", { name: file.name })} onPress={() => onRemove(file.id)} style={{ position: "absolute", top: 2, right: 2, width: 24, height: 24, backgroundColor: theme.colors.raised }} />}
      <FreshRing created={file.created_at} theme={theme} />
    </View>
  );
}

function Tile({ file, index, extra, hidden, theme, setRef, onPress, onNatural }: {
  file: Artifact; index: number; extra: number; hidden: boolean; theme: ResolvedTheme;
  setRef: (index: number, view: ViewInstance | null) => void; onPress: (index: number) => void; onNatural?: (ratio: number) => void;
}) {
  const reducedMotion = useReducedMotion();
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  // The count sits on a scrim over the picture, so it always uses the dark palette's ink.
  const overlay = resolveTheme({ dark: true, look: theme.look }).colors;
  return (
    <Pressable
      ref={(view) => setRef(index, view)}
      collapsable={false}
      accessibilityRole="imagebutton"
      accessibilityLabel={file.generation?.prompt || t("file.viewNamed", { name: file.name })}
      onPress={() => onPress(index)}
      style={[styles.tileBox, { opacity: hidden ? 0 : 1 }]}
    >
      <Image
        source={imageSource(file)}
        contentFit="cover"
        recyclingKey={file.id}
        transition={reducedMotion ? 0 : theme.motion.fast}
        onLoad={(event) => {
          setLoaded(true);
          const { width, height } = event.source;
          if (width > 0 && height > 0) onNatural?.(width / height);
        }}
        onError={() => { setLoaded(true); setFailed(true); }}
        style={StyleSheet.absoluteFill}
      />
      {!loaded && <Skeleton style={StyleSheet.absoluteFill} />}
      {failed && (
        <View style={[StyleSheet.absoluteFill, styles.center]}>
          <FileImage size={22} color={theme.colors.subtle} strokeWidth={1.7} />
        </View>
      )}
      {extra > 0 && (
        <View style={[StyleSheet.absoluteFill, styles.center, { backgroundColor: overlay.scrim }]}>
          <Text style={{ fontFamily: theme.fonts.monoMedium, fontSize: theme.scaledType.prose, color: overlay.ink }}>+{extra}</Text>
        </View>
      )}
    </Pressable>
  );
}

/** One, two, three or four tiles in a single rounded frame. Every tile opens the whole gallery. */
function ImageGrid({ images, theme, hiddenIndex, onOpen }: {
  images: Artifact[]; theme: ResolvedTheme; hiddenIndex: number; onOpen: (index: number, origin?: ImageOrigin) => void;
}) {
  const shown = images.slice(0, MAX_TILES);
  const extra = images.length - shown.length;
  const tiles = useRef<(ViewInstance | null)[]>([]);
  const [natural, setNatural] = useState<number>();
  const single = images.length === 1;
  const known = images[0] ? imageRatio(images[0]) || natural : undefined;
  const radius = theme.radius.lg;
  const setRef = (index: number, view: ViewInstance | null) => { tiles.current[index] = view; };
  // A viewer that was swiped to another image closes onto that image's tile; later images share the "+N" tile.
  const measureAt = (index: number, done: (rect: ImageRect | null) => void) => {
    const view = tiles.current[Math.min(index, shown.length - 1)];
    if (!view) { done(null); return; }
    view.measureInWindow((x, y, width, height) => done(width > 0 && height > 0 ? { x, y, width, height, radius } : null));
  };
  const open = (index: number) => measureAt(index, (rect) => onOpen(index, rect ? { rect, aspectRatio: single ? known : undefined, measureAt } : undefined));
  const tile = (index: number) => {
    const file = shown[index]!;
    return (
      <Tile
        key={file.id}
        file={file}
        index={index}
        extra={index === shown.length - 1 ? extra : 0}
        hidden={hiddenIndex === index || (index === shown.length - 1 && hiddenIndex >= shown.length)}
        theme={theme}
        setRef={setRef}
        onPress={open}
        onNatural={single ? setNatural : undefined}
      />
    );
  };
  const aspectRatio = single ? clamp(known ?? 4 / 3, 0.75, 1.6) : shown.length === 2 ? 2 / 1.05 : 1.4;
  return (
    <View style={[styles.grid, { aspectRatio, maxWidth: single ? 360 : 420, borderRadius: radius, backgroundColor: theme.colors.sunken, gap: GAP }]}>
      {shown.length === 1 && tile(0)}
      {shown.length === 2 && <View style={[styles.row, { gap: GAP }]}>{tile(0)}{tile(1)}</View>}
      {shown.length === 3 && (
        <View style={[styles.row, { gap: GAP }]}>
          <View style={{ flex: 1.35 }}>{tile(0)}</View>
          <View style={[styles.column, { gap: GAP }]}>{tile(1)}{tile(2)}</View>
        </View>
      )}
      {shown.length >= 4 && (
        <>
          <View style={[styles.row, { gap: GAP }]}>{tile(0)}{tile(1)}</View>
          <View style={[styles.row, { gap: GAP }]}>{tile(2)}{tile(3)}</View>
        </>
      )}
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, { borderRadius: radius, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.line }]} />
      <FreshRing created={newest(images)} theme={theme} />
    </View>
  );
}

export function ArtifactViewer({
  file,
  origin,
  onClose,
  onTransitionActive,
  images,
  initialIndex,
  versions,
  onIndexChange,
}: {
  file: Artifact;
  origin?: ImageOrigin;
  onClose: () => void;
  onTransitionActive?: (active: boolean) => void;
  images?: Artifact[];
  initialIndex?: number;
  versions?: Artifact[];
  onIndexChange?: (index: number) => void;
}) {
  return fileType(file) === "image"
    ? <ImageViewer file={file} origin={origin} onClose={onClose} onTransitionActive={onTransitionActive} images={images} initialIndex={initialIndex} onIndexChange={onIndexChange} />
    : <DocumentViewer file={file} versions={versions} onClose={onClose} />;
}

const styles = StyleSheet.create({
  files: { width: "100%", gap: 10, marginVertical: 8 },
  compactFiles: {
    width: undefined,
    flexDirection: "row",
    flexWrap: "wrap",
    paddingHorizontal: 8,
  },
  fill: { flex: 1 },
  center: { alignItems: "center", justifyContent: "center" },
  ring: { borderWidth: 1.5 },
  tile: { width: 36, height: 36, borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center" },
  card: { borderWidth: StyleSheet.hairlineWidth, flexDirection: "row", alignItems: "center" },
  compactCard: { maxWidth: 215 },
  cardOpen: { flexDirection: "row", alignItems: "center", gap: 11, padding: 10, flex: 1 },
  cardText: { flex: 1, minWidth: 0, gap: 1 },
  thumbnail: { width: 72, height: 72, overflow: "hidden" },
  grid: { width: "100%", overflow: "hidden" },
  row: { flex: 1, flexDirection: "row" },
  column: { flex: 1 },
  tileBox: { flex: 1, overflow: "hidden" },
});

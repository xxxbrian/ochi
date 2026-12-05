import { useEffect, useMemo, useRef, useState } from "react";
import { StyleSheet, View, type ViewStyle } from "react-native";
import Animated, {
  Easing,
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import { RefreshCw, X } from "lucide-react-native";
import { WebView } from "react-native-webview";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { localizedError, type DisplayError } from "../lib/errors";
import { getLocale, t, useI18n } from "../lib/i18n";
import { getAPIBaseURL, isConfiguredAPIBaseURL, webViewSource } from "../lib/api";
import { haptics } from "../lib/haptics";
import { useReducedMotion } from "../lib/reducedMotion";
import { useTheme } from "../providers/AppProvider";
import { ActionIcon, AppText, ErrorNotice } from "./ScreenChrome";

function WebViewProgressBar({ active }: { active: boolean }) {
  const { resolvedTheme } = useTheme();
  const reducedMotion = useReducedMotion();
  const progress = useSharedValue(0);

  useEffect(() => {
    if (!active || reducedMotion) {
      cancelAnimation(progress);
      progress.value = active ? 0.5 : 0;
      return;
    }
    progress.value = 0;
    progress.value = withRepeat(
      withTiming(1, { duration: 1100, easing: Easing.inOut(Easing.ease) }),
      -1,
      false,
    );
    return () => cancelAnimation(progress);
  }, [active, reducedMotion, progress]);

  const barStyle = useAnimatedStyle(() => ({
    opacity: active ? 1 : 0,
    transform: [{ translateX: (progress.value - 0.35) * 260 }],
  }));

  if (!active) return null;
  return (
    <View pointerEvents="none" style={[styles.progressTrack, { backgroundColor: resolvedTheme.colors.line }]}>
      <Animated.View
        style={[
          styles.progressFill,
          { backgroundColor: resolvedTheme.colors.accent },
          barStyle,
        ]}
      />
    </View>
  );
}

export function TrustedWebView({
  path,
  sessionId,
  retryKey,
  style,
}: {
  path: string;
  sessionId?: string;
  retryKey: number;
  style?: ViewStyle;
}) {
  const { locale } = useI18n();
  const { colors, dark, look } = useTheme();
  const ref = useRef<WebView<unknown>>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<DisplayError>("");
  const server = getAPIBaseURL();
  const configured = isConfiguredAPIBaseURL(server);

  useEffect(() => {
    setError("");
    setLoading(true);
  }, [retryKey, path, server]);

  // Bootstrap once per retry; live language changes dispatch an event instead of reloading.
  const source = useMemo(
    () =>
      configured
        ? webViewSource(path === "/native/computer" ? `${path}?${new URLSearchParams({
          locale: getLocale(), ...(sessionId ? { session_id: sessionId } : {}),
        })}` : path)
        : undefined,
    [path, retryKey, server, configured, sessionId],
  );
  const origin = configured ? new URL(server).origin : undefined;
  const documentScript = `document.documentElement.dataset.theme='${dark ? "dark" : "light"}';document.documentElement.dataset.look='${look}';document.documentElement.dataset.nativeShell='true';true;`;

  useEffect(() => {
    if (path === "/native/computer") {
      ref.current?.injectJavaScript(
        `window.dispatchEvent(new CustomEvent('ochi:native-locale',{detail:{locale:${JSON.stringify(getLocale())}}}));true;`,
      );
    }
  }, [locale, path]);

  useEffect(() => {
    ref.current?.injectJavaScript(documentScript);
  }, [documentScript]);

  return (
    <View style={[styles.body, { backgroundColor: colors.canvas }, style]}>
      <ErrorNotice error={source ? error : t("error.configureServer")} />
      <View style={styles.webWrap}>
        {source && (
          <WebView
            key={retryKey}
            ref={ref}
            source={source}
            sharedCookiesEnabled
            javaScriptEnabled
            domStorageEnabled
            bounces={false}
            contentInsetAdjustmentBehavior="never"
            mixedContentMode="never"
            allowsInlineMediaPlayback
            keyboardDisplayRequiresUserAction={false}
            injectedJavaScriptBeforeContentLoaded={documentScript}
            injectedJavaScript={documentScript}
            onLoadStart={() => setLoading(true)}
            onLoadEnd={() => {
              if (path === "/native/computer") {
                ref.current?.injectJavaScript(
                  `window.dispatchEvent(new CustomEvent('ochi:native-locale',{detail:{locale:${JSON.stringify(getLocale())}}}));true;`,
                );
              }
              setLoading(false);
            }}
            onError={() => {
              setLoading(false);
              setError(localizedError("error.connect"));
            }}
            onHttpError={() => {
              setLoading(false);
              setError(localizedError("error.forbidden"));
            }}
            onShouldStartLoadWithRequest={(request) => {
              try {
                return (
                  new URL(request.url).origin === origin ||
                  request.url === "about:blank"
                );
              } catch {
                return false;
              }
            }}
            style={{ backgroundColor: colors.canvas }}
          />
        )}
        <WebViewProgressBar active={Boolean(source && loading)} />
      </View>
    </View>
  );
}

/**
 * Reusable live Computer viewer mounted either inside the standalone `/computer` route
 * or inside Chat's wide >=720pt side-by-side split / compact overlay without reconnecting on rotation.
 */
export function ComputerEmbed({
  onClose,
  sessionId,
  showHeader = false,
  applySafeBottom = true,
  applySafeRight = false,
}: {
  onClose?: () => void;
  sessionId?: string;
  showHeader?: boolean;
  applySafeBottom?: boolean;
  applySafeRight?: boolean;
}) {
  useI18n();
  const { resolvedTheme } = useTheme();
  const insets = useSafeAreaInsets();
  const [retry, setRetry] = useState(0);

  return (
    <View
      style={[
        styles.container,
        {
          backgroundColor: resolvedTheme.colors.canvas,
          paddingRight: applySafeRight ? insets.right : 0,
          paddingBottom: applySafeBottom ? insets.bottom : 0,
        },
      ]}
    >
      {showHeader && (
        <View
          style={[
            styles.bar,
            {
              paddingTop: Math.max(insets.top, 8),
              borderBottomColor: resolvedTheme.colors.line,
              backgroundColor: resolvedTheme.colors.canvas,
            },
          ]}
        >
          <AppText
            weight="semibold"
            numberOfLines={1}
            maxFontSizeMultiplier={1.35}
            style={{
              flex: 1,
              fontFamily: resolvedTheme.uiFonts.semibold,
              fontSize: resolvedTheme.scaledType.ui,
              color: resolvedTheme.colors.ink,
            }}
          >
            {t("computer.title")}
          </AppText>
          <ActionIcon
            icon={RefreshCw}
            label={t("computer.reconnect")}
            onPress={() => {
              void haptics.tap();
              setRetry((value) => value + 1);
            }}
          />
          {onClose && (
            <ActionIcon
              icon={X}
              label={t("common.close")}
              onPress={() => {
                void haptics.tap();
                onClose();
              }}
            />
          )}
        </View>
      )}
      <TrustedWebView path="/native/computer" sessionId={sessionId} retryKey={retry} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  body: { flex: 1 },
  webWrap: { flex: 1, position: "relative" },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 14,
    paddingBottom: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  progressTrack: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    height: 2,
    overflow: "hidden",
  },
  progressFill: {
    width: 120,
    height: 2,
  },
});

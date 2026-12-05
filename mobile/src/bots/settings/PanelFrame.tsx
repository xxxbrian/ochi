import { createContext, useContext, useState, type ReactNode } from "react";
import { StyleSheet, View, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { router } from "expo-router";
import { useTokens } from "../../ui/Primitives";
import { PanelBar } from "./Inset";

export type Presentation = "page" | "pane";
export type PanelPage = { kind: "routine"; routineId?: string } | { kind: "files" } | { kind: "memory" };

/**
 * How a panel page moves: in a side pane sub-pages push inside the panel's own stack; on a full-screen page they
 * are ordinary routes, so system back gestures and deep links keep working.
 */
export type PanelNav = {
  botId: string;
  presentation: Presentation;
  push: (page: PanelPage) => void;
  back: () => void;
  close?: () => void;
};

export function pagePath(botId: string, page: PanelPage) {
  const base = `/bots/${encodeURIComponent(botId)}`;
  if (page.kind === "routine") return `${base}/routines/${encodeURIComponent(page.routineId ?? "new")}`;
  return `${base}/${page.kind}`;
}

export function routeNav(botId: string): PanelNav {
  return {
    botId,
    presentation: "page",
    push: (page) => router.push(pagePath(botId, page) as never),
    back: () => (router.canGoBack() ? router.back() : router.replace(`/bots/${encodeURIComponent(botId)}` as never)),
  };
}

const NavContext = createContext<PanelNav | null>(null);
export const PanelNavProvider = NavContext.Provider;
export function usePanelNav(botId: string): PanelNav {
  return useContext(NavContext) ?? routeNav(botId);
}

/**
 * One panel page: its bar, a keyboard-aware scroll body and the safe-area edges this presentation owns. A side
 * pane sits at the trailing edge beside the chat; a page owns every edge.
 */
export function PanelFrame({ nav, title, root = false, titleVisible, onScroll, right, children, footer }: {
  nav: PanelNav;
  title?: string;
  root?: boolean;
  titleVisible?: boolean;
  onScroll?: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  right?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const theme = useTokens();
  const insets = useSafeAreaInsets();
  const pane = nav.presentation === "pane";
  const [scrolled, setScrolled] = useState(false);
  const scroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const next = event.nativeEvent.contentOffset.y > 4;
    if (next !== scrolled) setScrolled(next);
    onScroll?.(event);
  };
  const onBack = root ? (pane ? undefined : nav.back) : nav.back;
  return (
    <View style={[styles.page, { backgroundColor: theme.colors.sunken }]}>
      <View style={{ paddingLeft: pane ? 0 : insets.left, paddingRight: insets.right }}>
        <PanelBar title={title} titleVisible={titleVisible ?? true} divider={scrolled} onBack={onBack} onClose={pane ? nav.close : undefined} right={right}
          topInset={insets.top} />
      </View>
      <KeyboardAwareScrollView bottomOffset={24} keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive"
        onScroll={scroll} scrollEventThrottle={32}
        contentContainerStyle={{
          paddingLeft: (pane ? 0 : insets.left) + theme.space["4"],
          paddingRight: insets.right + theme.space["4"],
          paddingTop: theme.space["2"],
          paddingBottom: insets.bottom + theme.space["8"],
        }}>
        <View style={[styles.column, { gap: theme.space["6"] }]}>{children}</View>
      </KeyboardAwareScrollView>
      {footer}
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  column: { width: "100%", maxWidth: 640, alignSelf: "center" },
});

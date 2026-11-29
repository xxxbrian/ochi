import { useState } from "react";
import { View } from "react-native";
import { RefreshCw } from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { t, useI18n } from "../lib/i18n";
import { haptics } from "../lib/haptics";
import { useTheme } from "../providers/AppProvider";
import { ActionIcon, PageHeader } from "../components/ScreenChrome";
import { TrustedWebView } from "../components/ComputerEmbed";

export function ComputerScreen() {
  useI18n();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [retry, setRetry] = useState(0);
  // Computer's trusted web shell already owns its own title/toolbar; keep only a compact
  // native back/reconnect header without repeating a second generic spinner or double title.
  return (
    <View style={{ flex: 1, backgroundColor: colors.canvas }}>
      <PageHeader
        title=""
        right={
          <ActionIcon
            icon={RefreshCw}
            label={t("computer.reconnect")}
            onPress={() => {
              void haptics.tap();
              setRetry((value) => value + 1);
            }}
          />
        }
      />
      <View style={{ flex: 1, paddingLeft: insets.left, paddingRight: insets.right, paddingBottom: insets.bottom }}>
        <TrustedWebView path="/native/computer" retryKey={retry} />
      </View>
    </View>
  );
}

export function AdminScreen() {
  useI18n();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [retry, setRetry] = useState(0);
  return (
    <View style={{ flex: 1, backgroundColor: colors.canvas }}>
      <PageHeader
        title={t("admin.title")}
        right={
          <ActionIcon
            icon={RefreshCw}
            label={t("computer.reconnect")}
            onPress={() => {
              void haptics.tap();
              setRetry((value) => value + 1);
            }}
          />
        }
      />
      <View style={{ flex: 1, paddingLeft: insets.left, paddingRight: insets.right, paddingBottom: insets.bottom }}>
        <TrustedWebView path="/admin/providers" retryKey={retry} />
      </View>
    </View>
  );
}

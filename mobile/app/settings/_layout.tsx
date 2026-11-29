import { Stack } from 'expo-router';
import { useTheme } from '../../src/providers/AppProvider';

// One header per settings page: each screen renders SettingsHeader (glass back/close button, centred title, optional
// "Saved" slot), so the native stack header stays off to avoid a double header.
export default function SettingsLayout() {
  const { colors } = useTheme();
  return <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.surface }, animation: 'slide_from_right', gestureEnabled: true }}>
    <Stack.Screen name="index" options={{ animation: 'none' }} />
    <Stack.Screen name="language" />
    <Stack.Screen name="appearance" />
    <Stack.Screen name="models" />
    <Stack.Screen name="memories" />
    <Stack.Screen name="data" />
    <Stack.Screen name="plugins" />
    <Stack.Screen name="updates" />
  </Stack>;
}

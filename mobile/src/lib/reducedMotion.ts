import { useEffect, useState, useSyncExternalStore } from 'react';
import { AccessibilityInfo } from 'react-native';
import { useReducedMotion as useReanimatedReducedMotion } from 'react-native-reanimated';

/**
 * Single canonical reduced-motion owner for the native app.
 * Combines:
 * 1. Reanimated's synchronous initial OS read (no first-paint motion flash),
 * 2. Live `AccessibilityInfo` subscription (responds immediately to OS toggles),
 * 3. Optional user in-app override from Appearance settings.
 */
let userOverride: boolean | null = null;
const overrideListeners = new Set<() => void>();

export function setReducedMotionOverride(value: boolean | null): void {
  if (userOverride === value) return;
  userOverride = value;
  for (const listener of overrideListeners) listener();
}

export function getReducedMotionOverride(): boolean | null {
  return userOverride;
}

function subscribeOverride(listener: () => void): () => void {
  overrideListeners.add(listener);
  return () => {
    overrideListeners.delete(listener);
  };
}

let cachedSystemReduced: boolean | null = null;
const systemListeners = new Set<() => void>();
let systemSubscribed = false;

function ensureSystemSubscription() {
  if (systemSubscribed) return;
  systemSubscribed = true;
  if (typeof AccessibilityInfo?.isReduceMotionEnabled === 'function') {
    AccessibilityInfo.isReduceMotionEnabled()
      .then((enabled) => {
        if (cachedSystemReduced !== enabled) {
          cachedSystemReduced = enabled;
          for (const listener of systemListeners) listener();
        }
      })
      .catch(() => undefined);
  }
  if (typeof AccessibilityInfo?.addEventListener === 'function') {
    AccessibilityInfo.addEventListener('reduceMotionChanged', (enabled) => {
      if (cachedSystemReduced !== enabled) {
        cachedSystemReduced = enabled;
        for (const listener of systemListeners) listener();
      }
    });
  }
}

function subscribeSystem(listener: () => void): () => void {
  ensureSystemSubscription();
  systemListeners.add(listener);
  return () => {
    systemListeners.delete(listener);
  };
}

function getSystemSnapshot(): boolean | null {
  return cachedSystemReduced;
}

export function useReducedMotion(): boolean {
  const override = useSyncExternalStore(subscribeOverride, getReducedMotionOverride, getReducedMotionOverride);
  const systemLive = useSyncExternalStore(subscribeSystem, getSystemSnapshot, getSystemSnapshot);
  const reanimatedSync = useReanimatedReducedMotion();
  const [initial] = useState<boolean>(() => Boolean(reanimatedSync));

  useEffect(() => {
    ensureSystemSubscription();
  }, []);

  if (override === true) return true;
  if (systemLive !== null) return systemLive;
  return Boolean(reanimatedSync ?? initial);
}

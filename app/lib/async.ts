import { cleanup, signal, type Signal } from "nsh";
import { t } from "nsh/i18n";
import { toast } from "../ui";

/** Displays the server's message for a failed action. Decode and network errors stay in the log. */
export function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return t("admin.operationFailedRetry");
}

/** Whether `error` is a cancelled request rather than a failure worth showing. */
export function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.message === "Aborted");
}

export interface Loader<T> {
  data: () => T | null;
  loading: () => boolean;
  error: () => string | null;
  reload: () => Promise<void>;
  set: (value: T | null) => void;
}

/**
 * A reloadable resource owned by the calling component. The latest request wins, older ones
 * are aborted, and everything is cancelled when the component goes away.
 */
export function createLoader<T>(fetcher: (signal: AbortSignal) => Promise<T>): Loader<T> {
  const data = signal<T | null>(null);
  const loading = signal(true);
  const error = signal<string | null>(null);
  let sequence = 0;
  let controller: AbortController | null = null;

  const reload = async (): Promise<void> => {
    const mine = ++sequence;
    controller?.abort();
    controller = new AbortController();
    loading.set(true);
    error.set(null);
    try {
      const value = await fetcher(controller.signal);
      if (mine === sequence) data.set(value);
    } catch (reason) {
      if (mine === sequence && !isAbort(reason)) error.set(errorText(reason));
    } finally {
      if (mine === sequence) loading.set(false);
    }
  };

  cleanup(() => {
    sequence += 1;
    controller?.abort();
  });
  void reload();
  return {
    data: () => data(),
    loading: () => loading(),
    error: () => error(),
    reload,
    set: (value) => data.set(value),
  };
}

export interface BusyState {
  busy?: Signal<boolean>;
  error?: Signal<string | null>;
}

/** Wraps a mutation: toggles `busy`, records a localized `error`, resolves `undefined` on failure. */
export async function attempt<T>(state: BusyState, fn: () => Promise<T>): Promise<T | undefined> {
  state.busy?.set(true);
  state.error?.set(null);
  try {
    return await fn();
  } catch (reason) {
    if (!isAbort(reason)) state.error?.set(errorText(reason));
    return undefined;
  } finally {
    state.busy?.set(false);
  }
}

export function notify(title: string, tone: "default" | "success" | "warning" | "danger" = "success"): void {
  toast({ title, tone });
}

export function notifyError(reason: unknown): void {
  toast({ title: errorText(reason), tone: "danger", durationMs: 5200 });
}

import { Text, View, cleanup, signal } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { t } from "nsh/i18n";
import { activeLocale, transport } from "../lib/state";
import { Button, Icon, LoadingDots, SkeletonRow } from "../ui";
import { ErrorLine, runStatusLabel, watchRequest } from "./bots/kit";
import type { Page } from "../lib/transport";
import type { ThreadDto } from "./settings/api";

const liveStatuses = new Set(["queued", "running", "waiting_user", "waiting_resource", "cancelling"]);
const PAGE_SIZE = 25;

export function ProjectChats(props: {
  projectId: string;
  query?: string;
  native: boolean;
  onOpen: (threadId: string) => void;
}) {
  const items = signal<ThreadDto[]>([]);
  const cursor = signal<string | null>(null);
  const loading = signal(true);
  const paging = signal(false);
  const error = signal<string | null>(null);
  const retry = signal(0);
  let pageRequest: AbortController | null = null;
  let loadedQuery = "";

  const fetchPage = (query: string, after: string | null, abort: AbortSignal) => {
    const params = new URLSearchParams({
      kind: "direct",
      limit: String(PAGE_SIZE),
      project_id: props.projectId,
    });
    if (query) params.set("q", query);
    if (after) params.set("cursor", after);
    return transport.get<Page<ThreadDto>>(`/api/v1/threads?${params}`, abort);
  };
  cleanup(() => pageRequest?.abort());
  watchRequest(
    () => ({ query: props.query?.trim() ?? "", attempt: retry() }),
    ({ query }, abort) => {
      pageRequest?.abort();
      paging.set(false);
      error.set(null);
      loading.set(true);
      const timer = setTimeout(
        async () => {
          try {
            const result = await fetchPage(query, null, abort);
            if (abort.aborted) return;
            loadedQuery = query;
            items.set(result.items ?? []);
            cursor.set(result.next_cursor ?? null);
          } catch (reason) {
            if (!abort.aborted) error.set(reason instanceof Error ? reason.message : t("error.load"));
          } finally {
            if (!abort.aborted) loading.set(false);
          }
        },
        query ? 180 : 0,
      );
      abort.addEventListener("abort", () => clearTimeout(timer), { once: true });
    },
  );
  const more = async () => {
    const after = cursor();
    if (!after || paging() || loading()) return;
    const request = new AbortController();
    pageRequest = request;
    paging.set(true);
    error.set(null);
    try {
      const result = await fetchPage(loadedQuery, after, request.signal);
      if (request.signal.aborted) return;
      const existing = new Set(items().map((item) => item.id));
      items.set([...items(), ...(result.items ?? []).filter((thread) => !existing.has(thread.id))]);
      cursor.set(result.next_cursor ?? null);
    } catch (reason) {
      if (!request.signal.aborted) error.set(reason instanceof Error ? reason.message : t("error.load"));
    } finally {
      if (!request.signal.aborted) paging.set(false);
    }
  };

  return (
    <View class="border-t border-border">
      <ErrorLine text={error()} />
      <If when={error() && !items().length}>
        <Button
          variant="ghost"
          size="sm"
          label={t("common.retry")}
          class="self-start"
          onPress={() => retry.update((value) => value + 1)}
        />
      </If>
      <If
        when={loading()}
        else={
          <If
            when={items().length > 0}
            else={
              <If when={!error()}>
                <Text class="py-8 text-center text-[13px] text-muted-foreground">
                  {props.query?.trim() ? t("nav.search.noResults") : t("chat.empty")}
                </Text>
              </If>
            }
          >
            <Each of={items()} key={(thread) => thread.id}>
              {(thread) => {
                const status = () => thread().latest_run_status;
                const date = () => {
                  const updated = new Date(thread().updated_at);
                  if (props.native) {
                    const today = new Date();
                    if (updated.toDateString() === today.toDateString()) return t("common.date.today");
                    today.setDate(today.getDate() - 1);
                    if (updated.toDateString() === today.toDateString()) return t("common.date.yesterday");
                  }
                  return updated.toLocaleDateString(activeLocale(), { month: "short", day: "numeric" });
                };
                const hint = () => {
                  const current = status();
                  return current && liveStatuses.has(current) ? runStatusLabel(current) : date();
                };
                return (
                  <BaseButton
                    class={`flex-row items-center gap-3 border-b border-border px-1 py-3 hover:bg-hover ${props.native ? "min-h-[60px]" : "min-h-[48px]"}`}
                    onPress={() => props.onOpen(thread().id)}
                  >
                    <View
                      class={
                        props.native ? "flex-1 min-w-0 gap-1" : "flex-1 min-w-0 flex-row items-center gap-3"
                      }
                    >
                      <Text class={`${props.native ? "" : "flex-1"} text-[14px] text-foreground truncate`}>
                        {thread().title || t("chat.newConversation")}
                      </Text>
                      <Text class="text-xs text-muted-foreground">{hint()}</Text>
                    </View>
                    <If when={props.native}>
                      <Icon name="chevron-right" size={16} tone="subtle" />
                    </If>
                  </BaseButton>
                );
              }}
            </Each>
            <If when={cursor()}>
              <View class="items-center py-2">
                <If
                  when={paging()}
                  else={
                    <Button
                      size="sm"
                      variant="ghost"
                      label={t("nav.sidebar.earlier")}
                      onPress={() => void more()}
                    />
                  }
                >
                  <LoadingDots label={t("admin.loading")} />
                </If>
              </View>
            </If>
          </If>
        }
      >
        <View class="gap-2 py-3">
          <SkeletonRow lines={1} />
          <SkeletonRow lines={1} />
          <SkeletonRow lines={1} />
        </View>
      </If>
    </View>
  );
}

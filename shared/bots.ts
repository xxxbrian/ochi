import type {
  Bot, BotAccess, BotGroup, BotGroupMessage, BotMemory, BotPolicy, BotRoutine, ProjectFileGrant, Snapshot,
} from "./contracts";

const botPath = (id: string) => `/api/bots/${encodeURIComponent(id)}`;
const groupPath = (id: string) => `/api/bot-groups/${encodeURIComponent(id)}`;
const routinePath = (bot: string, routine?: string) =>
  `${botPath(bot)}/routines${routine ? `/${encodeURIComponent(routine)}` : ""}`;
const body = (method: string, value: object) => ({ method, body: JSON.stringify(value) });
const remove = { method: "DELETE" };

export type BotSettings = Pick<Bot, "name" | "description" | "instructions"> &
  Partial<Pick<Bot, "id" | "version" | "avatar">> & { archived?: boolean };
export type RoutineSettings = Pick<BotRoutine, "in_chat" | "schedule"> &
  Partial<Pick<BotRoutine, "id" | "version">>;
export type GroupSettings = Pick<BotGroup, "name" | "members"> & Partial<Pick<BotGroup, "id" | "version">>;

export function createBotAPI(request: <T>(path: string, init?: { method?: string; body?: string; signal?: AbortSignal }) => Promise<T>) {
  return {
    policy: (signal?: AbortSignal) => request<BotPolicy>("/api/bot-settings", { signal }),
    list: (archived = false, signal?: AbortSignal) => request<Bot[]>(`/api/bots${archived ? "?archived=1" : ""}`, { signal }),
    get: (id: string, signal?: AbortSignal) => request<Bot>(botPath(id), { signal }),
    save: ({ id, name, description, instructions, avatar, archived, version }: BotSettings) =>
      request<Bot>(id ? botPath(id) : "/api/bots", body(id ? "PATCH" : "POST", { name, description, instructions, avatar, archived, version })),
    memories: (id: string) => request<BotMemory[]>(`${botPath(id)}/memory`),
    deleteMemory: (id: string, memory: string) => request<void>(`${botPath(id)}/memory/${encodeURIComponent(memory)}`, remove),
    access: (id: string) => request<BotAccess>(`${botPath(id)}/access`),
    setPlugin: (id: string, plugin: string, enabled: boolean) =>
      request<void>(`${botPath(id)}/plugins/${encodeURIComponent(plugin)}`, body("PUT", { enabled })),
    projectFiles: (project: string) => request<ProjectFileGrant[]>(`/api/projects/${encodeURIComponent(project)}/files`),
    setProjectFile: (id: string, file: ProjectFileGrant, enabled: boolean) =>
      request<void>(`${botPath(id)}/projects/${encodeURIComponent(file.project_id)}/files/${encodeURIComponent(file.artifact_id)}`, body("PUT", { enabled })),
    routines: (id: string) => request<BotRoutine[]>(routinePath(id)),
    saveRoutine: (id: string, value: RoutineSettings) =>
      request<BotRoutine>(routinePath(id, value.id), body(value.id ? "PATCH" : "POST", value)),
    deleteRoutine: (id: string, routine: string) => request<void>(routinePath(id, routine), remove),
    runRoutine: (id: string, routine: string) => request<Snapshot>(`${routinePath(id, routine)}/run`, body("POST", {})),
    groups: (signal?: AbortSignal) => request<BotGroup[]>("/api/bot-groups", { signal }),
    // Callers edit listed groups; send only what the server accepts.
    saveGroup: ({ id, name, members, version }: GroupSettings) =>
      request<BotGroup>(id ? groupPath(id) : "/api/bot-groups", body(id ? "PATCH" : "POST", { id, name, members, version })),
    deleteGroup: (id: string) => request<void>(groupPath(id), remove),
    groupMessages: (id: string, signal?: AbortSignal) => request<BotGroupMessage[]>(`${groupPath(id)}/messages`, { signal }),
    sendGroup: (id: string, text: string, replyId?: string) =>
      request<Snapshot[]>(`${groupPath(id)}/messages`, body("POST", { body: text, reply_id: replyId })),
  };
}

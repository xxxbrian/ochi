import { Text, View, host, mount, signal } from "nsh";
import { hydrateSession, hydrateStoredPreferences, sessionUser, setServerOrigin } from "../../lib/state";
import {
  pickAndroidReleaseFile,
  uploadAndroidReleaseFile,
  type AndroidReleaseSelection,
} from "../../lib/transfer";
import { LoginPage } from "../../pages/LoginPage";
import { ProjectsPage } from "../../pages/ProjectsPage";
import { Button } from "../../ui";

function ApkBridgeHarness() {
  const status = signal("idle");
  const picked = signal<AndroidReleaseSelection | null>(null);

  const pick = () => {
    status.set("picking");
    void pickAndroidReleaseFile()
      .then((res) => {
        if (!res) {
          status.set("pick:cancelled");
        } else if ("error" in res) {
          picked.set(null);
          status.set(`pick:err:${res.error}`);
        } else {
          picked.set(res);
          status.set(`picked:${res.kind}:${res.name}:${res.size}`);
        }
      })
      .catch((reason: unknown) => {
        status.set(`pick:throw:${reason instanceof Error ? reason.message : String(reason)}`);
      });
  };

  const startUpload = () => {
    const selected = picked();
    if (!selected) {
      status.set("no-selection");
      return;
    }
    status.set("uploading");
    void uploadAndroidReleaseFile<{ android: { version_code: number } }>(
      selected,
      "HTTP/1.1 notes",
      () => {},
      new AbortController().signal,
    )
      .then((saved) => status.set(`done:${saved.android.version_code}`))
      .catch((reason: unknown) => {
        const err = reason as { name?: string; status?: number; code?: string; message?: string };
        status.set(`err:${err.name ?? ""}:${err.status ?? ""}:${err.code ?? ""}:${err.message ?? ""}`);
      });
  };

  return (
    <View class="p-4 gap-2">
      <Text>{`status=${status()}`}</Text>
      <Button label="Pick APK" onPress={pick} />
      <Button label="Upload APK" onPress={startUpload} />
      <Button label="Switch origin" onPress={() => setServerOrigin("http://127.0.0.1:9999")} />
    </View>
  );
}

function Fixture() {
  const mode = String(host.params.mode ?? "login");
  if (mode === "projects") {
    void hydrateStoredPreferences().then(() => hydrateSession());
    return (
      <View class="flex-1">
        <If when={sessionUser()}>
          <ProjectsPage
            route={{ page: "projects", projectId: String(host.params.projectId ?? "") || null }}
            activeId={null}
            threads={[]}
            bots={[]}
            onNavigate={() => {}}
            onOpenComputer={() => {}}
            onToggleSidebar={() => {}}
            onOpenSearch={() => {}}
            onRefreshThreads={() => {}}
            onRefreshSidebarData={() => {}}
          />
        </If>
      </View>
    );
  }
  if (mode === "apk-bridge") {
    void hydrateStoredPreferences();
    return <ApkBridgeHarness />;
  }
  void hydrateStoredPreferences();
  return <LoginPage />;
}

mount(() => <Fixture />);

import { View, mount } from "nsh";
import { Window } from "nsh/desktop";
import { CsvViewer } from "../MediaViewers";

/** Headless host for `CsvViewer` (`nsh test app/ui/tests`). */
const CSV = "Surface,Engine,P95 latency\nDesktop Web,Chrome,120\nLinux,WebKit,95\nAndroid,Blink,\nWatch,Gecko,1000\n";

mount(() => (
  <Window id="main" title="csv-viewer-harness">
    <View class="flex-1 p-4 bg-background">
      <CsvViewer csv={CSV} />
    </View>
  </Window>
));

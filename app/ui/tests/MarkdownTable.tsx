import { List, View, mount } from "nsh";
import { Window } from "nsh/desktop";
import { MarkdownView } from "../MarkdownView";

/** Headless host for a table wider than a compact transcript (`markdown_table.test.tsx`). */
const TABLE = `| Surface | Engine | P95 latency | Result |
| --- | --- | ---: | --- |
| Desktop Web | Rust / WASM | 18 ms | Pass |
| Android | Kotlin host | 26 ms | Pass |`;

const rows = [
  { key: "settled", streaming: false },
  { key: "streaming", streaming: true },
];

mount(() => (
  <Window id="main" title="markdown-table-harness">
    <View class="flex-1 min-h-0 bg-background">
      <List each={rows} keyExtractor={(row) => row.key} class="flex-1">
        {(row) => (
          <View class="w-full self-center max-w-[744px] px-3.5 items-start">
            <View class="w-full min-w-0">
              <MarkdownView markdown={TABLE} streaming={row().streaming} />
            </View>
          </View>
        )}
      </List>
    </View>
  </Window>
));

import { List, View, mount } from "nsh";
import { Window } from "nsh/desktop";
import { MarkdownView } from "../MarkdownView";

/** Headless host for `TextView`'s own code blocks (`markdown_code.test.tsx`). */
const CODE = "const total = items.reduce((sum, item) => sum + item.price, 0);\nconsole.log(total);";

const rows = [
  { key: "settled", streaming: false, markdown: `Intro.\n\n\`\`\`ts\n${CODE}\n\`\`\`\n\nAfter.` },
  // The fence is still open: the reply is streaming, as a model sends it.
  { key: "streaming", streaming: true, markdown: `Intro.\n\n\`\`\`ts\n${CODE}` },
];

mount(() => (
  <Window id="main" title="markdown-code-harness">
    <View class="flex-1 min-h-0 bg-background">
      <List each={rows} keyExtractor={(row) => row.key} class="flex-1">
        {(row) => (
          <View class="w-full self-center max-w-[744px] px-3.5 items-start">
            <View class="w-full min-w-0">
              <MarkdownView markdown={row().markdown} streaming={row().streaming} />
            </View>
          </View>
        )}
      </List>
    </View>
  </Window>
));

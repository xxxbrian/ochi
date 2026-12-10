import { expect, open, test } from "nsh/test";

const CODE = "const total = items.reduce((sum, item) => sum + item.price, 0);\nconsole.log(total);";

// `TextView`'s code block: one built-in card per block, settled or streaming, whose copy
// action copies the whole code. The app draws no card of its own, so the built-in
// highlighter and the block kept while it streams stay in use.
test("a settled and a streaming code block each copy their code", async () => {
  using app = await open("MarkdownCode.tsx", { platform: "web", width: 390, height: 844 });
  await app.waitFor("label:Copy code >> nth=1");
  await app.press("label:Copy code >> nth=1");
  expect(app.clipboard()).toBe(CODE);
  await app.press("label:Copy code >> nth=0");
  expect(app.clipboard()).toBe(CODE);
});

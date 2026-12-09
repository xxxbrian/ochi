import { expect, open, test } from "nsh/test";

// Layout and scrolling in the NSH core only: the browser's DOM scrolling is not covered here.
test("a table wider than a 390px transcript scrolls to its last column", async () => {
  using app = await open("MarkdownTable.tsx", { platform: "web", width: 390, height: 844 });
  await app.waitFor("text:Result >> nth=1");
  for (const nth of [0, 1]) {
    const last = `text:Result >> nth=${nth}`;
    expect(app.layout(last)?.clipped).toBe(true);
    await app.scroll(`text:Surface >> nth=${nth}`, 300);
    const after = app.layout(last)!;
    expect(after.clipped).toBe(false);
    expect(after.x + after.width).toBeLessThanOrEqual(376);
  }
});

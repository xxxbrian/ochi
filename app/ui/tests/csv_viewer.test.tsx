import { expect, open, test } from "nsh/test";

const ROW_ORDER = ["Desktop Web", "Linux", "Android", "Watch"];

async function order(app: Awaited<ReturnType<typeof open>>) {
  const dump = await app.texts();
  return ROW_ORDER.map((name) => ({ name, at: dump.indexOf(name) })).sort((a, b) => a.at - b.at).map((x) => x.name);
}

for (const [width, height] of [[1280, 800], [390, 844]] as const) {
  test(`CSV header press cycles sort at ${width}px`, async () => {
    using app = await open("App.tsx", { platform: width > 600 ? "web" : "ios", width, height });
    await app.waitFor("id:csv-count");
    expect(app.texts()).toContain("4 rows × 3 columns");
    expect(app.texts()).toContain("Desktop Web");
    expect(app.accessibility("id:csv-sort:2")?.label).toBe("Sort by P95 latency");

    // Numeric, blanks last.
    await app.press("id:csv-sort:2");
    expect(await order(app)).toEqual(["Linux", "Desktop Web", "Watch", "Android"]);
    expect(app.accessibility("id:csv-sort:2")?.label).toBe("Sorted by P95 latency, ascending");
    expect(app.texts()).toContain("Sorted by P95 latency, ascending");

    await app.press("id:csv-sort:2");
    expect(await order(app)).toEqual(["Watch", "Desktop Web", "Linux", "Android"]);
    expect(app.accessibility("id:csv-sort:2")?.label).toBe("Sorted by P95 latency, descending");

    await app.press("id:csv-sort:2");
    expect(await order(app)).toEqual(ROW_ORDER);
    expect(app.accessibility("id:csv-sort:2")?.label).toBe("Sort by P95 latency");

    // Text collation on another column; keyboard activation.
    await app.press("id:csv-sort:0");
    expect(await order(app)).toEqual(["Android", "Desktop Web", "Linux", "Watch"]);
    await app.press("id:csv-sort:1");
    expect(app.accessibility("id:csv-sort:0")?.label).toBe("Sort by Surface");
  });
}

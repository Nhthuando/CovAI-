import { describe, expect, it } from "vitest";
import { parseSuggestLog } from "./useGlobalJobIndicator.js";

describe("parseSuggestLog", () => {
  it("parses generated and skipped job logs", () => {
    expect(parseSuggestLog("[2/5] Generated src/a.js")).toEqual({
      completedFiles: 2,
      totalFiles: 5,
      currentFile: "src/a.js",
    });
    expect(parseSuggestLog("[3/5] Skipped src/b.mjs")?.currentFile).toBe("src/b.mjs");
  });

  it("ignores unrelated log lines", () => {
    expect(parseSuggestLog("Job admitted (UNIT_TEST_SUGGEST)")).toBeNull();
    expect(parseSuggestLog(undefined)).toBeNull();
  });
});

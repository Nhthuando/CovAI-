import { describe, expect, it } from "vitest";
import { buildSafeIdMap, computeLayout, fillMissingLines, getComplexityLevel } from "./cfgLayout.js";

describe("computeLayout", () => {
  it("lays out nodes named like Object.prototype members", () => {
    const nodes = [
      { id: "constructor", label: "constructor" },
      { id: "__proto__", label: "__proto__" },
      { id: "toString", label: "toString" },
      { id: "ensureInitialized", label: "ensureInitialized" },
    ];
    const edges = [
      { from: "constructor", to: "__proto__" },
      { from: "__proto__", to: "toString" },
      { from: "toString", to: "ensureInitialized" },
    ];
    const out = computeLayout(nodes, edges);
    expect(out.nodes.map((n) => n.id)).toEqual(nodes.map((n) => n.id));
    out.nodes.forEach((n) => expect(Number.isFinite(n.x)).toBe(true));
    expect(out.edges).toHaveLength(3);
    out.edges.forEach((e) => expect(e.points.length).toBeGreaterThan(1));
  });

  it("keeps duplicate-named call-graph nodes apart when ids are unique", () => {
    const ids = buildSafeIdMap([{ id: "a" }, { id: "b" }, { id: "a" }]);
    expect(ids.get("a")).toBe("n0");
    expect(ids.get("b")).toBe("n1");
    const out = computeLayout(
      [{ id: "fn:0", label: "f" }, { id: "fn:1", label: "f" }],
      [{ from: "fn:0", to: "fn:1" }],
    );
    expect(out.nodes[0].y).not.toBe(out.nodes[1].y);
  });
});

describe("getComplexityLevel", () => {
  it.each([
    [4, "Low"],
    [5, "Moderate"],
    [10, "Moderate"],
    [11, "High"],
    [20, "High"],
    [21, "Critical"],
  ])("CC %i -> %s", (cc, level) => {
    expect(getComplexityLevel(cc)).toBe(level);
  });
});

describe("fillMissingLines", () => {
  it("gives join nodes the line of the following statement", () => {
    const nodes = [
      { id: "a", line: 3 },
      { id: "j", line: null },
      { id: "r", line: 9 },
    ];
    const edges = [
      { from: "a", to: "j" },
      { from: "j", to: "r" },
    ];
    expect(fillMissingLines(nodes, edges).map((n) => n.line)).toEqual([3, 9, 9]);
  });
});

import { describe, expect, it } from "vitest";
import {
  aiSummaryKey,
  findArchitectureNode,
  formatRoleLabel,
  resolveRoleTheme,
} from "./architectureUtils.js";

const THEMES = {
  route: { label: "Route", color: "c" },
  middleware: { label: "Middleware", color: "m" },
  unknown: { label: "Other", color: "u" },
};

describe("resolveRoleTheme", () => {
  it("returns the palette entry for known roles", () => {
    expect(resolveRoleTheme("middleware", THEMES).label).toBe("Middleware");
  });
  it("labels only the unknown role (or empty) as Other", () => {
    expect(resolveRoleTheme("unknown", THEMES).label).toBe("Other");
    expect(resolveRoleTheme(undefined, THEMES).label).toBe("Other");
  });
  it("keeps the own capitalized name for roles outside the palette", () => {
    const theme = resolveRoleTheme("gateway", THEMES);
    expect(theme.label).toBe("Gateway");
    expect(theme.color).toBe("u");
  });
});

describe("formatRoleLabel", () => {
  it("capitalizes and humanizes ids", () => {
    expect(formatRoleLabel("api-gateway")).toBe("Api gateway");
    expect(formatRoleLabel("")).toBe("");
  });
});

describe("aiSummaryKey", () => {
  it("scopes keys by snapshot and file", () => {
    expect(aiSummaryKey("s1", "a.js")).not.toBe(aiSummaryKey("s2", "a.js"));
    expect(aiSummaryKey("", "a.js")).toBe("");
  });
});

describe("findArchitectureNode", () => {
  const nodes = [
    { id: "n1", relativePath: "server/src/app.js" },
    { id: "n2", relativePath: "src/utils/a.js" },
  ];
  it("matches exact and normalized paths", () => {
    expect(findArchitectureNode(nodes, ".\\server\\src\\app.js").id).toBe("n1");
  });
  it("matches absolute paths by suffix and returns null when missing", () => {
    expect(findArchitectureNode(nodes, "D:/p/src/utils/a.js").id).toBe("n2");
    expect(findArchitectureNode(nodes, "nope.js")).toBeNull();
  });
});

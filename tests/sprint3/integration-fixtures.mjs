export const unitFiles = {
  "package.json": '{"name":"qa-unit","version":"1.0.0","scripts":{"test":"jest"},"devDependencies":{"jest":"29.7.0"}}',
  "src/add.js": "function add(a, b) { return a + b; }\nmodule.exports = { add };",
  "src/subtract.js": "function subtract(a, b) { return a - b; }\nmodule.exports = { subtract };",
};

export function unitDraft(name) {
  const [args, answer] = name === "add" ? ["2, 3", 5] : ["5, 3", 2];
  return {
    framework: "jest", sourceFile: "src/" + name + ".js", testFile: "src/" + name + ".test.js",
    fullUpdatedContent: 'const { ' + name + ' } = require("./' + name + '");\n' +
      'test("' + name + ' result", () => expect(' + name + '(' + args + ')).toBe(' + answer + '));',
  };
}

export function integrationArtifact({ project, snapshot }, { filePath, content, scenarioId, endpoint, status = "VERIFIED" }) {
  const [method, path] = endpoint.split(" ");
  return {
    projectId: project.id, snapshotId: snapshot.id, mode: "FULL", status, filePath, content,
    metaJson: JSON.stringify({ framework: "SUPERTEST", status, isValid: true, requests: [
      { scenarioId, testName: endpoint + " returns 200", method, path, url: path, expectedStatus: 200, status },
    ] }),
  };
}

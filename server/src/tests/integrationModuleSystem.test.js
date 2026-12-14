import fs from "fs";
import os from "os";
import path from "path";
import {
    detectProjectModuleSystem,
    assertCommonJsCompatibleTest,
    buildIntegrationTestPrompt,
} from "../services/integrationAiTestGenerator.service.js";

const makeRepo = (pkg) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "covai-modsys-"));
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg));
    return dir;
};

describe("Integration AI module system", () => {
    it("detects CommonJS when package.json has no type module", () => {
        expect(detectProjectModuleSystem(makeRepo({ type: "commonjs" }), ["const x = require('x');"])).toBe("commonjs");
        expect(detectProjectModuleSystem(makeRepo({}), [])).toBe("commonjs");
    });

    it("detects ESM from type module in the root or server package", () => {
        expect(detectProjectModuleSystem(makeRepo({ type: "module" }))).toBe("esm");
        const repo = makeRepo({});
        fs.mkdirSync(path.join(repo, "server"));
        fs.writeFileSync(path.join(repo, "server", "package.json"), JSON.stringify({ type: "module" }));
        expect(detectProjectModuleSystem(repo)).toBe("esm");
    });

    it("rejects ESM-only syntax for CommonJS projects with an AST syntax error", () => {
        const esm = "import request from 'supertest';\nawait jest.unstable_mockModule('openai', () => ({}));\nconst { default: app } = await import('../../server.js');\n";
        expect(() => assertCommonJsCompatibleTest(esm)).toThrow(/AST syntax error: this project is CommonJS/);
        const tla = "const request = require('supertest');\nconst app = await Promise.resolve(1);\n";
        expect(() => assertCommonJsCompatibleTest(tla)).toThrow(/top-level `await`/);
    });

    it("accepts CommonJS tests that only await inside functions", () => {
        const cjs = "const request = require('supertest');\njest.mock('../svc', () => ({}));\nconst { app } = require('../server');\nit('ok', async () => { await request(app).get('/'); });\n";
        expect(() => assertCommonJsCompatibleTest(cjs)).not.toThrow();
    });

    it("rejects jest.mock factories that use module-level variables", () => {
        const bad = "const mongoose = require('mongoose');\njest.mock('../svc', () => ({ id: new mongoose.Types.ObjectId() }));\n";
        expect(() => assertCommonJsCompatibleTest(bad)).toThrow(/module-level variables \(mongoose\)/);
    });

    it("allows mock-prefixed variables, globals and requires inside factories", () => {
        const ok = "const mockFn = jest.fn();\njest.mock('../svc', () => { const mongoose = require('mongoose'); return { fn: mockFn, id: new mongoose.Types.ObjectId(), now: Date.now() }; });\n";
        expect(() => assertCommonJsCompatibleTest(ok)).not.toThrow();
    });

    it("tells the model the detected module system", () => {
        const prompt = buildIntegrationTestPrompt({ endpoints: [], moduleSystem: "commonjs" });
        expect(prompt).toContain("this project is CommonJS");
        expect(prompt).toContain("NEVER use `import`");
    });
});

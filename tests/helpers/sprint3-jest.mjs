import { jest } from "@jest/globals";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function mockGemini(generateText = jest.fn(() => {
  throw new Error("Unexpected Gemini request");
})) {
  jest.unstable_mockModule(fileURLToPath(new URL("../../server/src/services/gemini.service.js", import.meta.url)), () => ({
    generateText,
    generateTextWithTelemetry: generateText,
    generateMultimodalText: generateText,
  }));
}

export async function withWorkspace(files, run) {
  const root = await mkdtemp(join(tmpdir(), "qa-auto-s3-"));
  try {
    for (const [file, content] of Object.entries(files)) {
      const destination = join(root, file);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, content);
    }
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

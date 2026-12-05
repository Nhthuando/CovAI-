import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const tempRoot = fileURLToPath(new URL("../../.tmp/", import.meta.url));

export async function withFiles(files, run) {
  await mkdir(tempRoot, { recursive: true });
  const root = await mkdtemp(join(tempRoot, "sprint2-"));
  try {
    for (const [file, content] of Object.entries(files)) {
      const path = join(root, file);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
    }
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

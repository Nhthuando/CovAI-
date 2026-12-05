import { afterAll, expect, test } from "@jest/globals";
import { disconnectDb } from "../../helpers/db.mjs";
import { addProjectMember, projectApi } from "../../helpers/project.mjs";
import { withProject } from "../../helpers/project-fixtures.mjs";

afterAll(disconnectDb);

test("TC_TUI_21 rejects a document one byte over 10 MiB", () =>
  withProject("tui-upload-limit", null, async ({ project, client }) => {
    const path = `/projects/${project.id}/ai-evaluations`;
    const editor = await addProjectMember(project, "EDITOR", "tui-upload-editor");
    const enabled = await client.patch(`${path}/settings/toggle`).send({ enabled: true });
    expect(enabled.status).toBe(200);
    const upload = await projectApi(editor).post(`${path}/sources/upload`)
      .attach("file", Buffer.alloc(10 * 1024 * 1024 + 1, "a"), "oversized.txt");
    expect(upload.status).toBe(413);
  }), 240_000);

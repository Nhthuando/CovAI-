import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { ServiceError } from "../utils/serviceError.js";

const mockGithubFetch = jest.fn();
const mockResolveToken = jest.fn(async () => ({
  token: "gho_test_user_A_token",
  login: "alice",
  scopes: ["repo"],
}));

await jest.unstable_mockModule("../services/githubOAuth.service.js", () => ({
  githubFetch: mockGithubFetch,
}));
await jest.unstable_mockModule("../services/gitCredentialHelper.service.js", () => ({
  normalizeCleanGithubUrl: (rawUrl) => {
    const clean = String(rawUrl || "").replace(/\.git\/?$/, "");
    const match = clean.match(/github\.com\/([^/]+)\/([^/]+)/i);
    return {
      owner: match[1],
      repo: match[2],
      cleanUrl: `https://github.com/${match[1]}/${match[2]}.git`,
      webUrl: `https://github.com/${match[1]}/${match[2]}`,
    };
  },
  resolveActingUserGithubToken: mockResolveToken,
}));

const { GitHubPlatformService } = await import("../services/githubPlatform.service.js");

describe("Task 7: GitHubPlatformService PR error details & cross-fork payload", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("extracts detailed validation message from GitHub 422 errors array", async () => {
    mockGithubFetch.mockResolvedValueOnce({
      ok: false,
      status: 422,
      json: async () => ({
        message: "Validation Failed",
        errors: [
          {
            resource: "PullRequest",
            code: "custom",
            message: "No commits between main and main",
          },
        ],
      }),
    });

    await expect(
      GitHubPlatformService.createPullRequest(
        "user-A",
        "https://github.com/ownerB/public-repo",
        {
          title: "Fix bug",
          head: "main",
          base: "main",
        },
      ),
    ).rejects.toMatchObject({
      statusCode: 422,
      code: "GITHUB_API_ERROR",
      message: "Validation Failed: No commits between main and main",
    });
  });

  it("sends cross-fork head ref (owner:branch) cleanly when creating a PR", async () => {
    mockGithubFetch.mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => ({
        id: 99,
        number: 12,
        title: "Cross-fork fix",
        state: "open",
        draft: false,
        html_url: "https://github.com/ownerB/public-repo/pull/12",
        head: { ref: "feat-fix" },
        base: { ref: "main" },
        created_at: "2026-12-13T10:00:00Z",
      }),
    });

    const pr = await GitHubPlatformService.createPullRequest(
      "user-A",
      "https://github.com/ownerB/public-repo",
      {
        title: "Cross-fork fix",
        body: "Fixes edge case",
        head: "alice:feat-fix",
        base: "main",
      },
    );

    expect(pr.number).toBe(12);
    expect(mockGithubFetch).toHaveBeenCalledWith(
      "https://api.github.com/repos/ownerB/public-repo/pulls",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          title: "Cross-fork fix",
          body: "Fixes edge case",
          head: "alice:feat-fix",
          base: "main",
          draft: false,
        }),
      }),
      {},
    );
  });

  it("surfaces 403 forbidden error cleanly", async () => {
    mockGithubFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({
        message: "Resource not accessible by integration",
      }),
    });

    await expect(
      GitHubPlatformService.createPullRequest(
        "user-A",
        "https://github.com/ownerB/public-repo",
        { title: "Test", head: "alice:feat", base: "main" },
      ),
    ).rejects.toBeInstanceOf(ServiceError);
  });
});

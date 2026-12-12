import type { RepositoryConfig } from "jingbong-shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EdgeWorker } from "../src/EdgeWorker.js";

describe("EdgeWorker.resolveGitHubToken precedence", () => {
	let savedGitHubTokenEnv: string | undefined;

	const repository = {
		id: "repo-1",
		name: "Repo One",
		repositoryPath: "/tmp/repo-one",
		workspaceBaseDir: "/tmp/workspaces",
		baseBranch: "main",
		linearWorkspaceId: "ws-1",
		isActive: true,
		githubUrl: "https://github.com/myorg/repo-one",
	} as RepositoryConfig;

	function resolve(
		event: { installationToken?: string },
		repo?: RepositoryConfig,
		appTokenProvider?: { getToken: () => Promise<string> },
	): Promise<string | undefined> {
		const fakeThis = {
			gitHubAppTokenProvider: appTokenProvider ?? null,
			logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
		};
		return (
			EdgeWorker.prototype as unknown as {
				resolveGitHubToken: (
					event: unknown,
					repository?: RepositoryConfig,
				) => Promise<string | undefined>;
			}
		).resolveGitHubToken.call(fakeThis, event, repo);
	}

	beforeEach(() => {
		savedGitHubTokenEnv = process.env.GITHUB_TOKEN;
		delete process.env.GITHUB_TOKEN;
	});

	afterEach(() => {
		if (savedGitHubTokenEnv === undefined) {
			delete process.env.GITHUB_TOKEN;
		} else {
			process.env.GITHUB_TOKEN = savedGitHubTokenEnv;
		}
	});

	it("prefers a forwarded installation token when present", async () => {
		process.env.GITHUB_TOKEN = "ghp_pat";
		const provider = { getToken: vi.fn().mockResolvedValue("ghs_minted") };

		const token = await resolve(
			{ installationToken: "ghs_forwarded" },
			repository,
			provider,
		);
		expect(token).toBe("ghs_forwarded");
		expect(provider.getToken).not.toHaveBeenCalled();
	});

	it("uses the self-minted App token before GITHUB_TOKEN", async () => {
		process.env.GITHUB_TOKEN = "ghp_pat";
		const provider = { getToken: vi.fn().mockResolvedValue("ghs_minted") };

		const token = await resolve({}, repository, provider);
		expect(token).toBe("ghs_minted");
		expect(provider.getToken).toHaveBeenCalled();
	});

	it("falls back to GITHUB_TOKEN when no App token provider is configured", async () => {
		process.env.GITHUB_TOKEN = "ghp_pat";

		const token = await resolve({}, repository);
		expect(token).toBe("ghp_pat");
	});
});

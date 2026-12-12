import type {
	EdgeWorkerConfig,
	JingbongAgentSession,
	RepositoryConfig,
	RunnerType,
} from "jingbong-shared";
import { createLogger } from "jingbong-shared";
import { describe, expect, it, vi } from "vitest";
import { RunnerConfigBuilder } from "../src/RunnerConfigBuilder.js";
import {
	ToolPermissionResolver,
	WRITABLE_DEFAULT_ALLOWED_TOOLS,
	WRITABLE_DISALLOWED_TOOLS,
} from "../src/ToolPermissionResolver.js";

function makeRepo(overrides: Partial<RepositoryConfig> = {}): RepositoryConfig {
	return {
		id: "repo-1",
		name: "alpha",
		repositoryPath: "/repos/alpha",
		workspaceBaseDir: "/worktrees",
		baseBranch: "main",
		linearWorkspaceId: "ws-1",
		mcpConfigPath: "/repos/alpha/.mcp.json",
		...overrides,
	};
}

function makeWritableSession(): JingbongAgentSession {
	return {
		id: "skill-build-issue-1-c1",
		type: "commentThread" as any,
		status: "active" as any,
		context: "commentThread" as any,
		createdAt: Date.now(),
		updatedAt: Date.now(),
		repositories: [{ repositoryId: "repo-1", baseBranchName: "main" }],
		workspace: {
			path: "/worktrees/ENG-1/build-c1",
			isGitWorktree: true,
		},
		checkout: {
			mode: "writable",
			repos: {
				"repo-1": {
					baseBranch: "main",
					branch: "jingbong/eng-1",
					startCommit: "deadbeef",
				},
			},
		},
	};
}

function makeBuilder(runnerType: RunnerType) {
	const mcpConfigProvider = {
		buildMcpConfig: vi.fn().mockReturnValue({
			linear: { type: "http", url: "https://mcp.linear.app" },
		}),
		buildMergedMcpConfigPath: vi.fn().mockReturnValue("/repos/alpha/.mcp.json"),
	};
	const runnerSelector = {
		getDefaultRunner: () => runnerType,
		determineRunnerSelection: () => ({ runnerType }),
		getDefaultModelForRunner: () => undefined,
		getDefaultFallbackModelForRunner: () => undefined,
	};
	return {
		builder: new RunnerConfigBuilder(mcpConfigProvider, runnerSelector),
		mcpConfigProvider,
	};
}

describe("Writable session isolation (Phase 4)", () => {
	it("ToolPermissionResolver disallows git push & gh and excludes MCP tools in writable mode", () => {
		const repoDefault = makeRepo();
		const repoExplicit = makeRepo({
			allowedTools: ["Read", "Edit", "mcp__linear"],
			disallowedTools: ["WebFetch"],
		});
		const resolver = new ToolPermissionResolver(
			{
				repositories: [repoDefault],
				jingbongHome: "/tmp/cyrus",
			} as EdgeWorkerConfig,
			createLogger({ component: "test" }),
		);

		expect(
			resolver.buildAllowedTools([repoDefault], undefined, "writable"),
		).toEqual([...WRITABLE_DEFAULT_ALLOWED_TOOLS]);

		expect(
			resolver.buildAllowedTools([repoExplicit], undefined, "writable"),
		).toEqual(["Read", "Edit"]);

		const disallowed = resolver.buildDisallowedTools(
			[repoExplicit],
			undefined,
			"writable",
		);
		for (const tool of WRITABLE_DISALLOWED_TOOLS) {
			expect(disallowed).toContain(tool);
		}
		expect(disallowed).toContain("WebFetch");
	});

	it("configures OpenCode writable sessions with standalone, bubblewrap sandbox, hiddenEnv, and no MCP/hooks/tokens", () => {
		const { builder, mcpConfigProvider } = makeBuilder("opencode");
		const repo = makeRepo();
		const session = makeWritableSession();

		const { config } = builder.buildIssueConfig({
			session,
			repository: repo,
			sessionId: session.id,
			systemPrompt: undefined,
			allowedTools: [...WRITABLE_DEFAULT_ALLOWED_TOOLS],
			allowedDirectories: ["/repos/alpha"],
			disallowedTools: [...WRITABLE_DISALLOWED_TOOLS],
			linearWorkspaceId: "ws-1",
			jingbongHome: "/tmp/cyrus",
			logger: createLogger({ component: "test" }),
			onMessage: () => {},
			onError: () => {},
			requireLinearWorkspaceId: () => "ws-1",
			githubToken: "ghs_secret_token",
			hiddenEnv: { LINEAR_API_KEY: "", GH_TOKEN: "" },
			gitMetadataDirectories: ["/repos/alpha/.git"],
			opencodeGlobalStateScope: "repository",
		});

		const anyConfig = config as Record<string, any>;
		expect(anyConfig.standalone).toBe(true);
		expect(anyConfig.inactivityTimeoutMs).toBe(20 * 60 * 1000);
		expect(anyConfig.env).toEqual({ LINEAR_API_KEY: "", GH_TOKEN: "" });
		expect(anyConfig.mcpConfig).toBeUndefined();
		expect(anyConfig.mcpConfigPath).toBeUndefined();
		expect(mcpConfigProvider.buildMcpConfig).not.toHaveBeenCalled();
		expect(anyConfig.hooks?.Stop).toBeUndefined();
		expect(anyConfig.additionalEnv?.JINGBONG_GH_TOKEN).toBeUndefined();
		if (process.platform === "linux") {
			expect(anyConfig.sandbox).toEqual({
				readWritePaths: expect.arrayContaining([
					"/worktrees/ENG-1/build-c1",
					"/repos/alpha/.git",
					"/tmp/cyrus/opencode-state/repositories/repo-1",
				]),
			});
		}
	});

	it("strips secrets and omits Stop hook, MCP, and JINGBONG_GH_TOKEN for Claude writable sessions", () => {
		const { builder, mcpConfigProvider } = makeBuilder("claude");
		const repo = makeRepo();
		const session = makeWritableSession();

		const { config } = builder.buildIssueConfig({
			session,
			repository: repo,
			sessionId: session.id,
			systemPrompt: undefined,
			allowedTools: [...WRITABLE_DEFAULT_ALLOWED_TOOLS],
			allowedDirectories: ["/repos/alpha"],
			disallowedTools: [...WRITABLE_DISALLOWED_TOOLS],
			linearWorkspaceId: "ws-1",
			jingbongHome: "/tmp/cyrus",
			logger: createLogger({ component: "test" }),
			onMessage: () => {},
			onError: () => {},
			requireLinearWorkspaceId: () => "ws-1",
			githubToken: "ghs_secret_token",
			hiddenEnv: { LINEAR_API_KEY: "", GITHUB_APP_PRIVATE_KEY: "" },
			sandboxSettings: { enabled: true },
		});

		const anyConfig = config as Record<string, any>;
		expect(anyConfig.hooks?.Stop).toBeUndefined();
		expect(anyConfig.mcpConfig).toBeUndefined();
		expect(anyConfig.mcpConfigPath).toBeUndefined();
		expect(mcpConfigProvider.buildMcpConfig).not.toHaveBeenCalled();
		expect(anyConfig.additionalEnv?.JINGBONG_GH_TOKEN).toBeUndefined();
		expect(anyConfig.additionalEnv?.LINEAR_API_KEY).toBe("");
		expect(anyConfig.additionalEnv?.GITHUB_APP_PRIVATE_KEY).toBe("");
	});
});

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
	READ_ONLY_DISALLOWED_TOOLS,
	ToolPermissionResolver,
} from "../src/ToolPermissionResolver.js";

function makeRepo(overrides: Partial<RepositoryConfig> = {}): RepositoryConfig {
	return {
		id: "repo-1",
		name: "alpha",
		repositoryPath: "/repos/alpha",
		workspaceBaseDir: "/worktrees",
		baseBranch: "main",
		linearWorkspaceId: "ws-1",
		allowedTools: ["Read(**)", "Edit(**)", "Write(**)", "Bash"],
		mcpConfigPath: "/repos/alpha/.mcp.json",
		...overrides,
	};
}

function makeSession(mode: "readonly" | "writable"): JingbongAgentSession {
	return {
		id: "session-1",
		type: "commentThread" as any,
		status: "active" as any,
		context: "commentThread" as any,
		createdAt: Date.now(),
		updatedAt: Date.now(),
		repositories: [{ repositoryId: "repo-1", baseBranchName: "main" }],
		workspace: {
			path: "/worktrees/ENG-1/abc12345",
			isGitWorktree: true,
		},
		checkout:
			mode === "readonly"
				? {
						mode: "readonly",
						repos: { "repo-1": { baseBranch: "main", commit: "deadbeef" } },
					}
				: {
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

describe("Read-only session enforcement", () => {
	it("ToolPermissionResolver returns read-only tools plus Glob/Grep and disallows write/Bash tools", () => {
		const repo = makeRepo({ disallowedTools: ["WebFetch"] });
		const resolver = new ToolPermissionResolver(
			{ repositories: [repo], jingbongHome: "/tmp/cyrus" } as EdgeWorkerConfig,
			createLogger({ component: "test" }),
		);

		const allowed = resolver.buildAllowedTools([repo], undefined, "readonly");
		const disallowed = resolver.buildDisallowedTools(
			[repo],
			undefined,
			"readonly",
		);

		expect(allowed).toContain("Read(**)");
		expect(allowed).toContain("Glob");
		expect(allowed).toContain("Grep");
		expect(allowed).not.toContain("Edit(**)");
		expect(allowed).not.toContain("Write(**)");
		expect(allowed).not.toContain("Bash");

		for (const tool of READ_ONLY_DISALLOWED_TOOLS) {
			expect(disallowed).toContain(tool);
		}
		expect(disallowed).toContain("WebFetch");
	});

	it("excludes worktree from Claude sandbox allowWrite and omits write hooks/MCP/GitHub token", () => {
		const { builder, mcpConfigProvider } = makeBuilder("claude");
		const repo = makeRepo();
		const session = makeSession("readonly");

		const { config } = builder.buildIssueConfig({
			session,
			repository: repo,
			sessionId: session.id,
			systemPrompt: "Read-only test",
			allowedTools: ["Read(**)", "Glob", "Grep"],
			allowedDirectories: ["/attachments", "/repos/alpha"],
			disallowedTools: [...READ_ONLY_DISALLOWED_TOOLS],
			linearWorkspaceId: "ws-1",
			jingbongHome: "/tmp/cyrus",
			logger: createLogger({ component: "test" }),
			onMessage: () => {},
			onError: () => {},
			requireLinearWorkspaceId: () => "ws-1",
			sandboxSettings: { enabled: true },
			sandboxWritablePaths: ["/Users/test/.supabase"],
			githubToken: "ghs_secret_token",
		});

		const anyConfig = config as Record<string, any>;
		expect(anyConfig.sandbox.filesystem.allowWrite).toEqual([]);
		expect(anyConfig.sandbox.filesystem.allowRead).not.toContain(
			"/Users/test/.supabase",
		);
		expect(anyConfig.hooks?.Stop).toBeUndefined();
		expect(anyConfig.mcpConfig).toBeUndefined();
		expect(anyConfig.mcpConfigPath).toBeUndefined();
		expect(mcpConfigProvider.buildMcpConfig).not.toHaveBeenCalled();
		expect(anyConfig.additionalEnv?.JINGBONG_GH_TOKEN).toBeUndefined();
	});

	it("sets standalone: true for OpenCode read-only sessions", () => {
		const { builder } = makeBuilder("opencode");
		const repo = makeRepo();
		const session = makeSession("readonly");

		const { config } = builder.buildIssueConfig({
			session,
			repository: repo,
			sessionId: session.id,
			systemPrompt: "Read-only OpenCode",
			allowedTools: ["Read(**)", "Glob", "Grep"],
			allowedDirectories: ["/repos/alpha"],
			disallowedTools: [...READ_ONLY_DISALLOWED_TOOLS],
			linearWorkspaceId: "ws-1",
			jingbongHome: "/tmp/cyrus",
			logger: createLogger({ component: "test" }),
			onMessage: () => {},
			onError: () => {},
			requireLinearWorkspaceId: () => "ws-1",
		});

		expect((config as Record<string, unknown>).standalone).toBe(true);
		expect(config.mcpConfig).toBeUndefined();
	});

	it("sets Codex sandbox to read-only with empty allowWrite and no writableRoots", () => {
		const { builder } = makeBuilder("codex");
		const repo = makeRepo();
		const session = makeSession("readonly");

		const { config } = builder.buildIssueConfig({
			session,
			repository: repo,
			sessionId: session.id,
			systemPrompt: "Read-only Codex",
			allowedTools: ["Read(**)", "Glob", "Grep"],
			allowedDirectories: ["/repos/alpha"],
			disallowedTools: [...READ_ONLY_DISALLOWED_TOOLS],
			linearWorkspaceId: "ws-1",
			jingbongHome: "/tmp/cyrus",
			logger: createLogger({ component: "test" }),
			onMessage: () => {},
			onError: () => {},
			requireLinearWorkspaceId: () => "ws-1",
			sandboxSettings: { enabled: true },
			sandboxWritablePaths: ["/Users/test/.supabase"],
		});

		const anyConfig = config as Record<string, any>;
		expect(anyConfig.sandbox).toBe("read-only");
		expect(anyConfig.sandboxSettings.allowWrite).toEqual([]);
		expect(anyConfig.writableRoots).toBeUndefined();
	});
});

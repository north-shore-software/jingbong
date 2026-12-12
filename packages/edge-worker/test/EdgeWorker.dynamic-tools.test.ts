import { LINEAR_DEFAULT_ALLOWED_TOOLS } from "jingbong-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_JINGBONG_HOME } from "./test-dirs.js";

// Mock dependencies BEFORE imports
vi.mock("jingbong-claude-runner", () => ({
	ClaudeRunner: vi.fn(),
	getSafeTools: vi.fn(() => [
		"Read",
		"Edit",
		"Write",
		"Glob",
		"Grep",
		"Task",
		"WebFetch",
		"WebSearch",
		"TaskCreate",
		"TaskUpdate",
		"TaskGet",
		"TaskList",
		"NotebookEdit",
		"Skill",
		"AskUserQuestion",
		"SendMessage",
		"PushNotification",
		"EnterPlanMode",
		"ExitPlanMode",
		"EnterWorktree",
		"ExitWorktree",
		"CronCreate",
		"CronDelete",
		"CronList",
		"ScheduleWakeup",
		"Monitor",
		"TaskStop",
		"ToolSearch",
		"DesignSync",
		"Workflow",
	]),
	getReadOnlyTools: vi.fn(() => [
		"Read",
		"Glob",
		"Grep",
		"WebFetch",
		"WebSearch",
		"TaskCreate",
		"TaskUpdate",
		"TaskGet",
		"TaskList",
		"Task",
		"Skill",
		"Monitor",
		"EnterPlanMode",
		"ExitPlanMode",
		"ToolSearch",
	]),
	getAllTools: vi.fn(() => [
		"Read",
		"Edit",
		"Write",
		"Glob",
		"Grep",
		"Bash",
		"Task",
		"WebFetch",
		"WebSearch",
		"TaskCreate",
		"TaskUpdate",
		"TaskGet",
		"TaskList",
		"NotebookEdit",
		"Skill",
		"AskUserQuestion",
		"SendMessage",
		"PushNotification",
		"EnterPlanMode",
		"ExitPlanMode",
		"EnterWorktree",
		"ExitWorktree",
		"CronCreate",
		"CronDelete",
		"CronList",
		"ScheduleWakeup",
		"Monitor",
		"TaskStop",
		"ToolSearch",
		"DesignSync",
		"Workflow",
	]),
}));
vi.mock("@linear/sdk");
vi.mock("jingbong-linear-event-transport");
vi.mock("../src/SharedApplicationServer.js");
vi.mock("../src/AgentSessionManager.js");
vi.mock("fs/promises", () => ({
	readFile: vi.fn(),
	writeFile: vi.fn(),
	mkdir: vi.fn(),
	rename: vi.fn(),
}));

import { LinearClient } from "@linear/sdk";
import { LinearEventTransport } from "jingbong-linear-event-transport";
import { AgentSessionManager } from "../src/AgentSessionManager.js";
import { EdgeWorker } from "../src/EdgeWorker.js";
import { SharedApplicationServer } from "../src/SharedApplicationServer.js";
import type { EdgeWorkerConfig, RepositoryConfig } from "../src/types.js";

describe("EdgeWorker - Dynamic Tools Configuration", () => {
	let edgeWorker: EdgeWorker;
	let mockConfig: EdgeWorkerConfig;

	beforeEach(() => {
		vi.clearAllMocks();

		// Mock console methods
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});

		// Create mock configuration
		mockConfig = {
			proxyUrl: "http://localhost:3000",
			jingbongHome: TEST_JINGBONG_HOME,
			linearAllowedTools: ["Read", "Write", "Edit"],
			repositories: [
				{
					id: "test-repo",
					name: "Test Repo",
					repositoryPath: "/test/repo",
					workspaceBaseDir: "/test/workspaces",
					baseBranch: "main",
					linearWorkspaceId: "test-workspace",
					isActive: true,
				},
			],
			linearWorkspaces: {
				"test-workspace": { linearToken: "test-token" },
			},
		};

		// Mock SharedApplicationServer
		vi.mocked(SharedApplicationServer).mockImplementation(function () {
			return {
				start: vi.fn().mockResolvedValue(undefined),
				stop: vi.fn().mockResolvedValue(undefined),
				getFastifyInstance: vi.fn().mockReturnValue({ post: vi.fn() }),
				getWebhookUrl: vi.fn().mockReturnValue("http://localhost:3456/webhook"),
				setWebhookHandler: vi.fn(),
				setOAuthCallbackHandler: vi.fn(),
			};
		} as any);

		// Mock AgentSessionManager
		vi.mocked(AgentSessionManager).mockImplementation(function () {
			return {
				addSession: vi.fn(),
				getSession: vi.fn(),
				removeSession: vi.fn(),
				getAllSessions: vi.fn().mockReturnValue([]),
				clearAllSessions: vi.fn(),
				on: vi.fn(), // EventEmitter method
			};
		} as any);

		// Mock LinearEventTransport
		vi.mocked(LinearEventTransport).mockImplementation(function () {
			return {
				register: vi.fn(),
				on: vi.fn(),
				removeAllListeners: vi.fn(),
			};
		} as any);

		// Mock LinearClient
		vi.mocked(LinearClient).mockImplementation(function () {
			return {
				viewer: vi
					.fn()
					.mockResolvedValue({ id: "test-user", email: "test@example.com" }),
				issue: vi.fn(),
				comment: vi.fn(),
				createComment: vi.fn(),
				webhook: vi.fn(),
				webhooks: vi.fn(),
				createWebhook: vi.fn(),
				updateWebhook: vi.fn(),
				deleteWebhook: vi.fn(),
				user: vi.fn(),
			};
		} as any);

		edgeWorker = new EdgeWorker(mockConfig);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe("buildAllowedTools", () => {
		// Access private method for testing
		const getBuildAllowedTools = (ew: EdgeWorker) =>
			(ew as any).buildAllowedTools.bind(ew);

		it("should fall back to repository-level allowed tools when configured", () => {
			const repository: RepositoryConfig = {
				...mockConfig.repositories[0],
				allowedTools: ["Read", "Write"],
			};

			const buildAllowedTools = getBuildAllowedTools(edgeWorker);
			const tools = buildAllowedTools(repository);

			// Verbatim — no implicit MCP appending.
			expect(tools).toEqual(["Read", "Write"]);
		});

		it("should fall back to global default allowed tools when no other config is available", () => {
			const repository: RepositoryConfig = {
				...mockConfig.repositories[0],
			};

			const buildAllowedTools = getBuildAllowedTools(edgeWorker);
			const tools = buildAllowedTools(repository);

			// Uses the explicit linearAllowedTools from mockConfig verbatim.
			expect(tools).toEqual(["Read", "Write", "Edit"]);
		});

		it("should fall back to the Linear platform default when no configuration is provided", () => {
			const configWithoutDefaults: EdgeWorkerConfig = {
				...mockConfig,
				linearAllowedTools: undefined,
			};

			const edgeWorkerNoDefaults = new EdgeWorker(configWithoutDefaults);
			const buildAllowedTools = getBuildAllowedTools(edgeWorkerNoDefaults);

			const repository: RepositoryConfig = {
				...mockConfig.repositories[0],
			};

			const tools = buildAllowedTools(repository);
			// LINEAR_DEFAULT_ALLOWED_TOOLS already includes mcp__linear,
			// mcp__jingbong-tools explicitly — no appending.
			expect(tools).toEqual([...LINEAR_DEFAULT_ALLOWED_TOOLS]);
			expect(tools).toContain("Bash");
		});

		it("LINEAR_DEFAULT_ALLOWED_TOOLS explicitly includes the workspace MCP prefixes", () => {
			// The default lives in jingbong-core. This test pins the contract — if
			// the constant ever stops including these prefixes, repository
			// sessions silently lose access to them and we should fail loud.
			expect(LINEAR_DEFAULT_ALLOWED_TOOLS).toContain("mcp__linear");
			expect(LINEAR_DEFAULT_ALLOWED_TOOLS).toContain("mcp__jingbong-tools");
		});
	});

	describe("buildDisallowedTools", () => {
		// Access private method for testing
		const getBuildDisallowedTools = (ew: EdgeWorker) =>
			(ew as any).buildDisallowedTools.bind(ew);

		it("should use repository-level disallowed tools when configured", () => {
			const repository: RepositoryConfig = {
				...mockConfig.repositories[0],
				disallowedTools: ["WebFetch", "WebSearch"],
			};

			const buildDisallowedTools = getBuildDisallowedTools(edgeWorker);
			const tools = buildDisallowedTools(repository);

			expect(tools).toEqual(["WebFetch", "WebSearch"]);
		});

		it("should fall back to global default disallowed tools when no other config is available", () => {
			const repository: RepositoryConfig = {
				...mockConfig.repositories[0],
			};

			// Add global default disallowed tools
			const configWithDefaults: EdgeWorkerConfig = {
				...mockConfig,
				defaultDisallowedTools: ["Bash", "DangerousTool"],
			};
			const ew = new EdgeWorker(configWithDefaults);

			const buildDisallowedTools = getBuildDisallowedTools(ew);
			const tools = buildDisallowedTools(repository);

			expect(tools).toEqual(["Bash", "DangerousTool"]);
		});

		it("should return empty array when no configuration is provided (no defaults)", () => {
			const repository: RepositoryConfig = {
				...mockConfig.repositories[0],
			};

			const buildDisallowedTools = getBuildDisallowedTools(edgeWorker);
			const tools = buildDisallowedTools(repository);

			// Unlike allowedTools, disallowedTools has no defaults
			expect(tools).toEqual([]);
		});

		it("should prefer repository-level disallowed tools over global defaults", () => {
			const repository: RepositoryConfig = {
				...mockConfig.repositories[0],
				disallowedTools: ["RepoLevel"],
			};

			const configWithGlobal: EdgeWorkerConfig = {
				...mockConfig,
				defaultDisallowedTools: ["GlobalLevel"],
			};
			const ew = new EdgeWorker(configWithGlobal);

			const buildDisallowedTools = getBuildDisallowedTools(ew);
			expect(buildDisallowedTools(repository)).toEqual(["RepoLevel"]);
		});
	});
});

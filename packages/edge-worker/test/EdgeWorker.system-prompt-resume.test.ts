import { readFile } from "node:fs/promises";
import { LinearClient } from "@linear/sdk";
import { ClaudeRunner } from "jingbong-claude-runner";
import type {
	LinearAgentSessionCreatedWebhook,
	LinearAgentSessionPromptedWebhook,
} from "jingbong-core";
import {
	isAgentSessionCreatedWebhook,
	isAgentSessionPromptedWebhook,
} from "jingbong-core";
import { LinearEventTransport } from "jingbong-linear-event-transport";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSessionManager } from "../src/AgentSessionManager.js";
import { EdgeWorker } from "../src/EdgeWorker.js";
import { SharedApplicationServer } from "../src/SharedApplicationServer.js";
import type { EdgeWorkerConfig, RepositoryConfig } from "../src/types.js";
import { TEST_JINGBONG_HOME } from "./test-dirs.js";

// Mock fs/promises
vi.mock("fs/promises", () => ({
	readFile: vi.fn(),
	writeFile: vi.fn(),
	mkdir: vi.fn(),
	rename: vi.fn(),
}));

// Mock dependencies
vi.mock("jingbong-claude-runner");
vi.mock("jingbong-codex-runner");
vi.mock("jingbong-linear-event-transport");
vi.mock("@linear/sdk");
vi.mock("../src/SharedApplicationServer.js");
vi.mock("../src/AgentSessionManager.js");
vi.mock("jingbong-core", async (importOriginal) => {
	const actual = (await importOriginal()) as any;
	return {
		...actual,
		isAgentSessionCreatedWebhook: vi.fn(),
		isAgentSessionPromptedWebhook: vi.fn(),
		PersistenceManager: vi.fn().mockImplementation(function () {
			return {
				loadEdgeWorkerState: vi.fn().mockResolvedValue(null),
				saveEdgeWorkerState: vi.fn().mockResolvedValue(undefined),
			};
		}),
	};
});
vi.mock("file-type");

describe("EdgeWorker - System Prompt Resume", () => {
	let edgeWorker: EdgeWorker;
	let mockConfig: EdgeWorkerConfig;
	let mockLinearClient: any;
	let mockClaudeRunner: any;
	let mockAgentSessionManager: any;
	let capturedClaudeRunnerConfig: any = null;

	const mockRepository: RepositoryConfig = {
		id: "test-repo",
		name: "Test Repo",
		repositoryPath: "/test/repo",
		workspaceBaseDir: "/test/workspaces",
		baseBranch: "main",
		linearWorkspaceId: "test-workspace",
		isActive: true,
		allowedTools: ["Read", "Edit"],
		labelPrompts: {
			debugger: ["bug", "error"],
			builder: ["feature", "enhancement"],
			scoper: ["scope", "research"],
		},
	};

	beforeEach(() => {
		vi.clearAllMocks();

		// Mock console methods
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});

		// Mock LinearClient
		mockLinearClient = {
			issue: vi.fn().mockResolvedValue({
				id: "issue-123",
				identifier: "TEST-123",
				title: "Test Issue with Bug",
				description: "This is a bug that needs fixing",
				url: "https://linear.app/test/issue/TEST-123",
				branchName: "test-branch",
				state: { name: "Todo" },
				team: { id: "team-123" },
				labels: vi.fn().mockResolvedValue({
					nodes: [{ name: "bug" }], // This should trigger debugger prompt
				}),
			}),
			workflowStates: vi.fn().mockResolvedValue({
				nodes: [
					{ id: "state-1", name: "Todo", type: "unstarted", position: 0 },
					{ id: "state-2", name: "In Progress", type: "started", position: 1 },
				],
			}),
			updateIssue: vi.fn().mockResolvedValue({ success: true }),
			createAgentActivity: vi.fn().mockResolvedValue({ success: true }),
			comments: vi.fn().mockResolvedValue({ nodes: [] }),
			rawRequest: vi.fn(), // Add rawRequest to avoid validation warnings
		};
		vi.mocked(LinearClient).mockImplementation(function () {
			return mockLinearClient;
		});

		// Mock ClaudeRunner to capture config
		mockClaudeRunner = {
			supportsStreamingInput: true,
			start: vi.fn().mockResolvedValue({ sessionId: "claude-session-123" }),
			startStreaming: vi
				.fn()
				.mockResolvedValue({ sessionId: "claude-session-123" }),
			stop: vi.fn(),
			isStreaming: vi.fn().mockReturnValue(false),
			addStreamMessage: vi.fn(),
			updatePromptVersions: vi.fn(),
		};
		vi.mocked(ClaudeRunner).mockImplementation(function (config: any) {
			capturedClaudeRunnerConfig = config;
			return mockClaudeRunner;
		});

		// Mock AgentSessionManager
		const mockSession: any = {
			id: "agent-session-123",
			externalSessionId: "agent-session-123",
			claudeSessionId: "claude-session-123",
			issueId: "issue-123",
			issueContext: {
				trackerId: "linear",
				issueId: "issue-123",
				issueIdentifier: "TEST-123",
			},
			issue: {
				id: "issue-123",
				identifier: "TEST-123",
				title: "Test Issue with Bug",
				branchName: "test-branch",
			},
			repositories: [{ repositoryId: "test-repo", baseBranchName: "main" }],
			workspace: { path: "/test/workspaces/TEST-123", isGitWorktree: true },
			claudeRunner: mockClaudeRunner,
		};
		mockAgentSessionManager = {
			createCyrusAgentSession: vi.fn().mockReturnValue(mockSession),
			getSession: vi.fn().mockReturnValue(mockSession),
			addAgentRunner: vi.fn(),
			getAllClaudeRunners: vi.fn().mockReturnValue([]),
			serializeState: vi.fn().mockReturnValue({ sessions: {}, entries: {} }),
			restoreState: vi.fn(),
			postAnalyzingThought: vi.fn().mockResolvedValue(null),
			createThoughtActivity: vi.fn().mockResolvedValue(undefined),
			setActivitySink: vi.fn(),
			getActivitySink: vi.fn().mockReturnValue(undefined),
			waitForPendingMessages: vi.fn().mockResolvedValue(undefined),
			on: vi.fn(), // EventEmitter method
		};
		vi.mocked(AgentSessionManager).mockImplementation(function () {
			return mockAgentSessionManager;
		});

		// Mock SharedApplicationServer
		vi.mocked(SharedApplicationServer).mockImplementation(function () {
			return {
				start: vi.fn().mockResolvedValue(undefined),
				stop: vi.fn().mockResolvedValue(undefined),
				getFastifyInstance: vi.fn().mockReturnValue({ post: vi.fn() }),
				getWebhookUrl: vi.fn().mockReturnValue("http://localhost:3456/webhook"),
				registerOAuthCallbackHandler: vi.fn(),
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

		// Mock type guards
		vi.mocked(isAgentSessionCreatedWebhook).mockReturnValue(false);
		vi.mocked(isAgentSessionPromptedWebhook).mockReturnValue(false);

		// Mock readFile to return debugger prompt
		vi.mocked(readFile).mockImplementation(async (path: any) => {
			if (path.includes("debugger.md")) {
				return `<version-tag value="debugger-v1.0.0" />
# Debugger System Prompt

You are in debugger mode. Fix bugs systematically.`;
			}
			// Return default prompt template
			return `<version-tag value="default-v1.0.0" />
# Default Template

Repository: {{repository_name}}
Issue: {{issue_identifier}}`;
		});

		mockConfig = {
			proxyUrl: "http://localhost:3000",
			jingbongHome: TEST_JINGBONG_HOME,
			repositories: [mockRepository],
			linearWorkspaces: {
				"test-workspace": { linearToken: "test-token" },
			},
			handlers: {
				createWorkspace: vi.fn().mockResolvedValue({
					path: "/test/workspaces/TEST-123",
					isGitWorktree: false,
				}),
			},
		};

		edgeWorker = new EdgeWorker(mockConfig);

		// Inject mock issue tracker for the test repository
		const mockIssueTracker = {
			fetchIssue: vi.fn().mockImplementation(async (issueId: string) => {
				return mockLinearClient.issue(issueId);
			}),
			getIssueLabels: vi.fn().mockResolvedValue([{ name: "bug" }]),
			getClient: vi.fn().mockReturnValue({}),
		};
		(edgeWorker as any).issueTrackers.set(
			mockRepository.linearWorkspaceId,
			mockIssueTracker,
		);
		vi.spyOn(
			(edgeWorker as any).gitService,
			"createSessionCheckout",
		).mockResolvedValue({
			workspace: { path: "/test/workspaces/TEST-123", isGitWorktree: true },
			checkout: {
				mode: "readonly",
				repos: { "test-repo": { baseBranch: "main", commit: "abc1234" } },
			},
		});
		vi.spyOn(
			(edgeWorker as any).gitService,
			"removeSessionWorktree",
		).mockResolvedValue(undefined);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("should include system prompt when creating initial ClaudeRunner", async () => {
		const issue = await mockLinearClient.issue("issue-123");
		await edgeWorker.startSession({
			sessionId: "agent-session-123",
			sessionKey: "root1234",
			mode: "readonly",
			workspaceId: "test-workspace",
			issue,
			rootCommentId: "root1234",
			commentId: "root1234",
			prompt: "/label-based-prompt please fix this bug",
			repositories: [mockRepository],
		});

		expect(vi.mocked(ClaudeRunner)).toHaveBeenCalled();
		expect(capturedClaudeRunnerConfig).toBeDefined();
		expect(capturedClaudeRunnerConfig.appendSystemPrompt).toContain(
			"You are in debugger mode. Fix bugs systematically.",
		);
	});

	it("should include system prompt when resuming ClaudeRunner (bug fixed)", async () => {
		capturedClaudeRunnerConfig = null;
		const issue = await mockLinearClient.issue("issue-123");
		(edgeWorker as any).issueTrackers.get(
			mockRepository.linearWorkspaceId,
		).fetchComment = vi.fn().mockResolvedValue(null);

		await edgeWorker.promptSession({
			sessionId: "agent-session-123",
			workspaceId: "test-workspace",
			issue,
			rootCommentId: "root1234",
			commentId: "c-2",
			prompt: "Please fix this bug",
		});

		expect(vi.mocked(ClaudeRunner)).toHaveBeenCalled();
		expect(capturedClaudeRunnerConfig).toBeDefined();
		expect(capturedClaudeRunnerConfig.appendSystemPrompt).toContain(
			"You are in debugger mode. Fix bugs systematically.",
		);
	});
});

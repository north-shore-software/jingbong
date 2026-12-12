import { LinearClient } from "@linear/sdk";
import { LinearEventTransport } from "jingbong-linear-event-transport";
import { createJingbongToolsServer } from "jingbong-mcp-tools";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSessionManager } from "../src/AgentSessionManager.js";
import { EdgeWorker } from "../src/EdgeWorker.js";
import { SharedApplicationServer } from "../src/SharedApplicationServer.js";
import type { EdgeWorkerConfig, RepositoryConfig } from "../src/types.js";
import { TEST_JINGBONG_HOME } from "./test-dirs.js";

vi.mock("fs/promises");
vi.mock("jingbong-claude-runner");
vi.mock("jingbong-mcp-tools");
vi.mock("jingbong-codex-runner");
vi.mock("jingbong-linear-event-transport");
vi.mock("@linear/sdk");
vi.mock("../src/SharedApplicationServer.js");
vi.mock("../src/AgentSessionManager.js");
vi.mock("jingbong-core", async (importOriginal) => {
	const actual = (await importOriginal()) as any;
	return {
		...actual,
		PersistenceManager: vi.fn().mockImplementation(function () {
			return {
				loadEdgeWorkerState: vi.fn().mockResolvedValue(null),
				saveEdgeWorkerState: vi.fn().mockResolvedValue(undefined),
			};
		}),
	};
});

describe("EdgeWorker - jingbong-tools MCP Configuration", () => {
	let edgeWorker: EdgeWorker;

	const mockRepository: RepositoryConfig = {
		id: "test-repo",
		name: "Test Repo",
		repositoryPath: "/test/repo",
		workspaceBaseDir: "/test/workspaces",
		baseBranch: "main",
		linearWorkspaceId: "test-workspace",
		isActive: true,
		allowedTools: ["Read", "Edit"],
	};

	beforeEach(() => {
		vi.clearAllMocks();
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});

		vi.mocked(createJingbongToolsServer).mockImplementation(() => {
			return { server: {} } as any;
		});

		vi.mocked(AgentSessionManager).mockImplementation(function () {
			return {
				hasAgentRunner: vi.fn().mockReturnValue(false),
				getSession: vi.fn().mockReturnValue(null),
				on: vi.fn(),
			} as any;
		});

		vi.mocked(SharedApplicationServer).mockImplementation(function () {
			return {
				start: vi.fn().mockResolvedValue(undefined),
				stop: vi.fn().mockResolvedValue(undefined),
				getFastifyInstance: vi.fn().mockReturnValue({ post: vi.fn() }),
				getWebhookUrl: vi.fn().mockReturnValue("http://localhost:3456/webhook"),
				registerOAuthCallbackHandler: vi.fn(),
			} as any;
		});

		vi.mocked(LinearEventTransport).mockImplementation(function () {
			return {
				register: vi.fn(),
				on: vi.fn(),
				removeAllListeners: vi.fn(),
			} as any;
		});

		vi.mocked(LinearClient).mockImplementation(function () {
			return {
				users: {
					me: vi.fn().mockResolvedValue({
						id: "user-123",
						name: "Test User",
					}),
				},
			} as any;
		});

		const mockConfig: EdgeWorkerConfig = {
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
		(edgeWorker as any).repositories.set("test-repo", mockRepository);
		(edgeWorker as any).issueTrackers.set(mockRepository.linearWorkspaceId, {
			fetchIssue: vi.fn(),
			getIssueLabels: vi.fn().mockResolvedValue([]),
			getClient: vi.fn().mockReturnValue({}),
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("should build jingbong-tools MCP config and create server with parentSessionId", () => {
		const parentSessionId = "parent-session-123";
		const mcpConfig = (edgeWorker as any).mcpConfigService.buildMcpConfig(
			mockRepository.id,
			mockRepository.linearWorkspaceId,
			parentSessionId,
		);

		expect(mcpConfig).toHaveProperty("jingbong-tools");
		expect(createJingbongToolsServer).toHaveBeenCalledWith(
			expect.any(Object),
			expect.objectContaining({
				parentSessionId,
			}),
		);
	});

	it("should include JINGBONG_API_KEY as Authorization header for jingbong-tools MCP config", () => {
		const previousApiKey = process.env.JINGBONG_API_KEY;
		process.env.JINGBONG_API_KEY = "test-jingbong-api-key";

		try {
			const mcpConfig = (edgeWorker as any).mcpConfigService.buildMcpConfig(
				mockRepository.id,
				mockRepository.linearWorkspaceId,
				"parent-session-123",
			);
			const jingbongToolsConfig = mcpConfig["jingbong-tools"] as {
				headers?: Record<string, string>;
			};

			expect(jingbongToolsConfig.headers?.Authorization).toBe(
				"Bearer test-jingbong-api-key",
			);
		} finally {
			if (previousApiKey === undefined) {
				delete process.env.JINGBONG_API_KEY;
			} else {
				process.env.JINGBONG_API_KEY = previousApiKey;
			}
		}
	});

	it("should validate jingbong-tools MCP Authorization header against JINGBONG_API_KEY", () => {
		const previousApiKey = process.env.JINGBONG_API_KEY;
		process.env.JINGBONG_API_KEY = "test-jingbong-api-key";

		try {
			expect(
				(edgeWorker as any).mcpConfigService.isAuthorizationValid(
					"Bearer test-jingbong-api-key",
				),
			).toBe(true);
			expect(
				(edgeWorker as any).mcpConfigService.isAuthorizationValid(
					"Bearer wrong-key",
				),
			).toBe(false);
			expect(
				(edgeWorker as any).mcpConfigService.isAuthorizationValid(undefined),
			).toBe(false);
		} finally {
			if (previousApiKey === undefined) {
				delete process.env.JINGBONG_API_KEY;
			} else {
				process.env.JINGBONG_API_KEY = previousApiKey;
			}
		}
	});
});

import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	Issue,
	RepositoryConfig,
	SessionCheckout,
	Workspace,
} from "cyrus-core";
import { OpenCodeRunner } from "cyrus-opencode-runner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EdgeWorker } from "../src/EdgeWorker.js";
import { SharedApplicationServer } from "../src/SharedApplicationServer.js";
import { CommentThreadActivitySink } from "../src/sinks/CommentThreadActivitySink.js";
import type { EdgeWorkerConfig } from "../src/types.js";

vi.mock("cyrus-opencode-runner");
vi.mock("cyrus-linear-event-transport");
vi.mock("../src/SharedApplicationServer.js");

describe("EdgeWorker comment sessions (Phase 2)", () => {
	let tmpRoot: string;
	let cyrusHome: string;
	let edgeWorker: EdgeWorker;
	let capturedOpenCodeConfigs: any[];
	let mockCreateComment: ReturnType<typeof vi.fn>;
	let mockIssue: Issue;
	let repo: RepositoryConfig;

	beforeEach(() => {
		vi.clearAllMocks();
		capturedOpenCodeConfigs = [];
		tmpRoot = mkdtempSync(join(tmpdir(), "ew-comment-session-"));
		cyrusHome = join(tmpRoot, "cyrus-home");
		mkdirSync(cyrusHome, { recursive: true });

		repo = {
			id: "repo-1",
			name: "alpha",
			repositoryPath: join(tmpRoot, "repos", "alpha"),
			workspaceBaseDir: join(cyrusHome, "worktrees"),
			baseBranch: "main",
			linearWorkspaceId: "ws-1",
			isActive: true,
		};

		vi.mocked(SharedApplicationServer).mockImplementation(function () {
			return {
				start: vi.fn().mockResolvedValue(undefined),
				stop: vi.fn().mockResolvedValue(undefined),
				getFastifyInstance: vi.fn().mockReturnValue({ post: vi.fn() }),
				getWebhookUrl: vi.fn().mockReturnValue("http://localhost:3456/webhook"),
				registerOAuthCallbackHandler: vi.fn(),
			};
		} as any);

		vi.mocked(OpenCodeRunner).mockImplementation(function (
			this: any,
			config: any,
		) {
			capturedOpenCodeConfigs.push(config);
			let running = false;
			Object.defineProperty(this, "constructor", {
				value: { name: "OpenCodeRunner" },
				configurable: true,
			});
			Object.assign(this, {
				supportsStreamingInput: false,
				isRunning: () => running,
				stop: vi.fn(),
				start: vi.fn().mockImplementation(async () => {
					running = true;
					config.onMessage?.({
						type: "system",
						subtype: "init",
						session_id: "oc-session-1",
						model: "openai/gpt-5",
						tools: [],
					});
					config.onMessage?.({
						type: "result",
						subtype: "success",
						result: "Answer from read-only session.",
						is_error: false,
					});
					running = false;
					return { sessionId: "oc-session-1" };
				}),
			});
			return this;
		});

		const config: EdgeWorkerConfig = {
			cyrusHome,
			defaultRunner: "opencode",
			repositories: [repo],
			linearWorkspaces: {
				"ws-1": { linearToken: "linear-token" },
			},
		};
		edgeWorker = new EdgeWorker(config);

		mockIssue = {
			id: "issue-1",
			identifier: "ENG-10",
			title: "Investigate timeout",
			description: "Timeout details",
			url: "https://linear.app/acme/issue/ENG-10",
			branchName: "louis/eng-10-investigate-timeout",
			team: Promise.resolve({ id: "t-1", key: "ENG", name: "Engineering" }),
			labels: () => Promise.resolve({ nodes: [] }),
			comments: () => Promise.resolve({ nodes: [] }),
			attachments: () => Promise.resolve({ nodes: [] }),
			children: () => Promise.resolve({ nodes: [] }),
			inverseRelations: () => Promise.resolve({ nodes: [] }),
		} as unknown as Issue;

		mockCreateComment = vi.fn().mockResolvedValue({ id: "reply-1" });
		(edgeWorker as any).issueTrackers.set("ws-1", {
			fetchIssue: vi.fn().mockResolvedValue(mockIssue),
			fetchComment: vi.fn().mockResolvedValue({
				id: "c-2",
				body: "Follow-up question",
				createdAt: new Date("2026-12-11T00:00:00Z"),
				user: Promise.resolve({ name: "Alice" }),
			}),
			createComment: mockCreateComment,
			getPlatformType: () => "linear",
		});
	});

	afterEach(() => {
		rmSync(tmpRoot, { recursive: true, force: true });
		vi.restoreAllMocks();
	});

	it("starts a read-only session with standalone OpenCode, posts reply via sink, removes worktree, and recreates on follow-up", async () => {
		const wtPath = join(cyrusHome, "worktrees", "ENG-10", "root1234");
		const checkout: SessionCheckout = {
			mode: "readonly",
			repos: {
				"repo-1": { baseBranch: "main", commit: "1111111222222233333333" },
			},
		};
		const workspace: Workspace = {
			path: wtPath,
			isGitWorktree: true,
			resolvedBaseBranches: { "repo-1": { branch: "main", source: "default" } },
		};

		const createCheckoutSpy = vi
			.spyOn((edgeWorker as any).gitService, "createSessionCheckout")
			.mockImplementation(async () => {
				mkdirSync(wtPath, { recursive: true });
				return { workspace, checkout };
			});
		const removeWorktreeSpy = vi
			.spyOn((edgeWorker as any).gitService, "removeSessionWorktree")
			.mockImplementation(async (p: string) => {
				rmSync(p, { recursive: true, force: true });
			});

		await edgeWorker.startSession({
			sessionId: "comment-issue-1-root1234",
			sessionKey: "root1234",
			mode: "readonly",
			workspaceId: "ws-1",
			issue: mockIssue,
			rootCommentId: "root1234",
			commentId: "root1234",
			prompt: "Why does it time out?",
			repositories: [repo],
			creator: { id: "u-1", name: "Alice" },
		});

		expect(createCheckoutSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionKey: "root1234",
				mode: "readonly",
				repositories: [repo],
			}),
		);
		// Must not write .claude/settings.local.json in read-only mode
		expect(existsSync(join(wtPath, ".claude", "settings.local.json"))).toBe(
			false,
		);
		// OpenCode runs standalone with read-only tools
		expect(capturedOpenCodeConfigs).toHaveLength(1);
		expect(capturedOpenCodeConfigs[0].standalone).toBe(true);
		expect(capturedOpenCodeConfigs[0].allowedTools).toContain("Glob");
		expect(capturedOpenCodeConfigs[0].allowedTools).toContain("Grep");
		expect(capturedOpenCodeConfigs[0].disallowedTools).toEqual(
			expect.arrayContaining(["Edit", "Write", "NotebookEdit", "Bash"]),
		);
		// Final response posted as a reply in the comment thread via CommentThreadActivitySink
		expect(mockCreateComment).toHaveBeenCalledWith(
			"issue-1",
			expect.objectContaining({
				parentId: "root1234",
				body: expect.stringContaining("Answer from read-only session."),
			}),
		);
		// Header includes commit from durable SessionCheckout
		expect(mockCreateComment.mock.calls[0]![1].body).toContain("`1111111`");
		// Worktree removed after run
		expect(removeWorktreeSpy).toHaveBeenCalledWith(wtPath);
		expect(existsSync(wtPath)).toBe(false);

		// Follow-up recreates the worktree from durable checkout without fetching
		await edgeWorker.promptSession({
			sessionId: "comment-issue-1-root1234",
			workspaceId: "ws-1",
			issue: mockIssue,
			rootCommentId: "root1234",
			commentId: "c-2",
			prompt: "What about line 42?",
			creator: { id: "u-1", name: "Alice" },
		});

		expect(createCheckoutSpy).toHaveBeenCalledTimes(2);
		expect(createCheckoutSpy.mock.calls[1]![0]).toEqual(
			expect.objectContaining({
				sessionKey: "root1234",
				mode: "readonly",
				existing: checkout,
			}),
		);
		expect(capturedOpenCodeConfigs).toHaveLength(2);
		expect(capturedOpenCodeConfigs[1].standalone).toBe(true);
		expect(capturedOpenCodeConfigs[1].resumeSessionId).toBe("oc-session-1");
		expect(removeWorktreeSpy).toHaveBeenCalledTimes(2);
	});

	it("posts an error reply and does not create a session when checkout fails", async () => {
		vi.spyOn(
			(edgeWorker as any).gitService,
			"createSessionCheckout",
		).mockRejectedValue(new Error("git fetch origin main failed"));

		await edgeWorker.startSession({
			sessionId: "comment-issue-1-fail1",
			sessionKey: "fail1",
			mode: "readonly",
			workspaceId: "ws-1",
			issue: mockIssue,
			rootCommentId: "fail1",
			commentId: "fail1",
			prompt: "Check this",
			repositories: [repo],
		});

		expect(mockCreateComment).toHaveBeenCalledWith("issue-1", {
			parentId: "fail1",
			body: expect.stringContaining("git fetch origin main failed"),
		});
		expect(
			(edgeWorker as any).agentSessionManager.getSession(
				"comment-issue-1-fail1",
			),
		).toBeUndefined();
		expect(OpenCodeRunner).not.toHaveBeenCalled();
	});

	it("re-attaches CommentThreadActivitySink when restoring persisted sessions", () => {
		edgeWorker.restoreMappings({
			agentSessions: {
				"comment-issue-1-r1": {
					id: "comment-issue-1-r1",
					type: "commentThread" as any,
					status: "complete" as any,
					context: "commentThread" as any,
					createdAt: 1,
					updatedAt: 2,
					repositories: [{ repositoryId: "repo-1", baseBranchName: "main" }],
					workspace: {
						path: join(cyrusHome, "worktrees", "ENG-10", "r1"),
						isGitWorktree: true,
					},
					sessionKey: "r1",
					checkout: {
						mode: "readonly",
						repos: { "repo-1": { baseBranch: "main", commit: "abcdef1" } },
					},
					commentThread: {
						workspaceId: "ws-1",
						issueId: "issue-1",
						rootCommentId: "r1",
					},
				},
			},
			agentSessionEntries: { "comment-issue-1-r1": [] },
		});

		const sink = (edgeWorker as any).agentSessionManager.getActivitySink(
			"comment-issue-1-r1",
		);
		expect(sink).toBeInstanceOf(CommentThreadActivitySink);
	});
});

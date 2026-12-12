import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	Issue,
	RepositoryConfig,
	SessionCheckout,
	Workspace,
} from "jingbong-core";
import { OpenCodeRunner } from "jingbong-opencode-runner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EdgeWorker } from "../src/EdgeWorker.js";
import { SharedApplicationServer } from "../src/SharedApplicationServer.js";
import { CommentThreadActivitySink } from "../src/sinks/CommentThreadActivitySink.js";
import type { EdgeWorkerConfig } from "../src/types.js";

vi.mock("jingbong-opencode-runner");
vi.mock("jingbong-linear-event-transport");
vi.mock("../src/SharedApplicationServer.js");

describe("EdgeWorker comment sessions (Phase 2)", () => {
	let tmpRoot: string;
	let jingbongHome: string;
	let edgeWorker: EdgeWorker;
	let capturedOpenCodeConfigs: any[];
	let mockCreateComment: ReturnType<typeof vi.fn>;
	let mockIssue: Issue;
	let repo: RepositoryConfig;

	beforeEach(() => {
		vi.clearAllMocks();
		capturedOpenCodeConfigs = [];
		tmpRoot = mkdtempSync(join(tmpdir(), "ew-comment-session-"));
		jingbongHome = join(tmpRoot, "cyrus-home");
		mkdirSync(jingbongHome, { recursive: true });

		repo = {
			id: "repo-1",
			name: "alpha",
			repositoryPath: join(tmpRoot, "repos", "alpha"),
			workspaceBaseDir: join(jingbongHome, "worktrees"),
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
			jingbongHome,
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
		const wtPath = join(jingbongHome, "worktrees", "ENG-10", "root1234");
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
						path: join(jingbongHome, "worktrees", "ENG-10", "r1"),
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
		expect((edgeWorker as any).commentThreadToSession.get("r1")).toBe(
			"comment-issue-1-r1",
		);
	});

	it("binds a thread:new skill session once its first top-level reply is posted, persists the map, and resumes on follow-up", async () => {
		const wtPath = join(jingbongHome, "worktrees", "ENG-10", "opt-c1");
		const checkout: SessionCheckout = {
			mode: "readonly",
			repos: {
				"repo-1": { baseBranch: "main", commit: "aaaaaaa1111111" },
			},
		};
		const workspace: Workspace = {
			path: wtPath,
			isGitWorktree: true,
			resolvedBaseBranches: { "repo-1": { branch: "main", source: "default" } },
		};
		vi.spyOn(
			(edgeWorker as any).gitService,
			"createSessionCheckout",
		).mockImplementation(async () => {
			mkdirSync(wtPath, { recursive: true });
			return { workspace, checkout };
		});
		vi.spyOn(
			(edgeWorker as any).gitService,
			"removeSessionWorktree",
		).mockImplementation(async (p: string) => {
			rmSync(p, { recursive: true, force: true });
		});

		let replySeq = 0;
		mockCreateComment.mockImplementation(async () => ({
			id: `opt-posted-${++replySeq}`,
		}));

		// Override mock OpenCodeRunner for this test to emit split replies on turn 1
		let turn = 0;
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
					turn += 1;
					running = true;
					config.onMessage?.({
						type: "system",
						subtype: "init",
						session_id: "oc-opt-1",
						model: "openai/gpt-5",
						tools: [],
					});
					config.onMessage?.({
						type: "result",
						subtype: "success",
						result:
							turn === 1
								? "**Question:** Cache?\n<<<reply>>>\n**Option A:** Memory"
								: "Option A uses an in-process LRU map.",
						is_error: false,
					});
					running = false;
					return { sessionId: "oc-opt-1" };
				}),
			});
			return this;
		});

		// Pre-bind an existing thread to verify opt does not hijack it
		(edgeWorker as any).commentThreadToSession.set(
			"existing-thread",
			"comment-issue-1-existing",
		);

		await edgeWorker.startSession({
			sessionId: "skill-opt-issue-1-c1",
			sessionKey: "opt-c1",
			mode: "readonly",
			workspaceId: "ws-1",
			issue: mockIssue,
			rootCommentId: undefined,
			commentId: "c1",
			prompt: "Cache?",
			repositories: [repo],
			bindThread: false,
			nudgeOnEmptyResponse: true,
			outputShaping: {
				splitReplies: true,
				newThread: true,
				quotedPrefix: "> Cache?\n\n",
				errorParentId: "existing-thread",
				errorPrefix: "`opt` failed: ",
			},
			buildInitialPrompt: async () => ({
				userPrompt: "Custom opt skill prompt",
			}),
		});

		// Top-level thread created and second <<<reply>>> part posted under it
		expect(mockCreateComment).toHaveBeenNthCalledWith(1, "issue-1", {
			body: expect.stringContaining("> Cache?\n\n**Question:** Cache?"),
			parentId: undefined,
		});
		expect(mockCreateComment).toHaveBeenNthCalledWith(2, "issue-1", {
			body: "**Option A:** Memory",
			parentId: "opt-posted-1",
		});

		// New thread is bound & persisted; existing thread untouched
		const serialized = edgeWorker.serializeMappings();
		expect(serialized.commentThreadToSession).toEqual({
			"existing-thread": "comment-issue-1-existing",
			"opt-posted-1": "skill-opt-issue-1-c1",
		});
		expect(
			serialized.agentSessions?.["skill-opt-issue-1-c1"]?.commentThread
				?.rootCommentId,
		).toBe("opt-posted-1");

		// Follow-up in the new opt thread resumes the same session without re-quoting
		await edgeWorker.promptSession({
			sessionId: "skill-opt-issue-1-c1",
			workspaceId: "ws-1",
			issue: mockIssue,
			rootCommentId: "opt-posted-1",
			commentId: "c-followup",
			prompt: "Tell me more about Option A",
		});

		expect(capturedOpenCodeConfigs).toHaveLength(2);
		expect(capturedOpenCodeConfigs[1].resumeSessionId).toBe("oc-opt-1");
		expect(mockCreateComment).toHaveBeenNthCalledWith(3, "issue-1", {
			body: expect.stringContaining("Option A uses an in-process LRU map."),
			parentId: "opt-posted-1",
		});
		expect(mockCreateComment.mock.calls[2]![1].body).not.toContain("> Cache?");
	});

	it("nudges on empty output for readonly skills and posts error if still empty", async () => {
		const wtPath = join(jingbongHome, "worktrees", "ENG-10", "cp-empty");
		vi.spyOn(
			(edgeWorker as any).gitService,
			"createSessionCheckout",
		).mockImplementation(async () => {
			mkdirSync(wtPath, { recursive: true });
			return {
				workspace: { path: wtPath, isGitWorktree: true },
				checkout: {
					mode: "readonly",
					repos: { "repo-1": { baseBranch: "main", commit: "bbbbbbb" } },
				},
			};
		});
		vi.spyOn(
			(edgeWorker as any).gitService,
			"removeSessionWorktree",
		).mockResolvedValue(undefined);

		vi.mocked(OpenCodeRunner).mockImplementation(function (
			this: any,
			config: any,
		) {
			capturedOpenCodeConfigs.push(config);
			Object.defineProperty(this, "constructor", {
				value: { name: "OpenCodeRunner" },
				configurable: true,
			});
			Object.assign(this, {
				supportsStreamingInput: false,
				isRunning: () => false,
				stop: vi.fn(),
				start: vi.fn().mockImplementation(async () => {
					config.onMessage?.({
						type: "system",
						subtype: "init",
						session_id: "oc-empty-1",
						model: "openai/gpt-5",
						tools: [],
					});
					config.onMessage?.({
						type: "result",
						subtype: "success",
						result: "",
						is_error: false,
					});
					return { sessionId: "oc-empty-1" };
				}),
			});
			return this;
		});

		await edgeWorker.startSession({
			sessionId: "skill-cp-issue-1-empty",
			sessionKey: "cp-empty",
			mode: "readonly",
			workspaceId: "ws-1",
			issue: mockIssue,
			rootCommentId: "cp-thread",
			commentId: "empty",
			prompt: "",
			repositories: [repo],
			nudgeOnEmptyResponse: true,
			outputShaping: {
				splitReplies: true,
				errorPrefix: "`cp` failed: ",
				errorParentId: "cp-thread",
			},
			buildInitialPrompt: async () => ({ userPrompt: "Run cp" }),
		});

		// 1 initial run + 2 nudges = 3 runner invocations
		expect(capturedOpenCodeConfigs).toHaveLength(3);
		expect(capturedOpenCodeConfigs[1].resumeSessionId).toBe("oc-empty-1");
		expect(capturedOpenCodeConfigs[2].resumeSessionId).toBe("oc-empty-1");
		expect(mockCreateComment).toHaveBeenCalledWith("issue-1", {
			body: "⚠️ `cp` failed: the agent produced no output",
			parentId: "cp-thread",
		});
	});
});

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	EdgeWorkerConfig,
	RepositoryConfig,
	SessionCheckout,
	Workspace,
} from "jingbong-core";
import { OpenCodeRunner } from "jingbong-opencode-runner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EdgeWorker } from "../src/EdgeWorker.js";
import { SharedApplicationServer } from "../src/SharedApplicationServer.js";
import { CommentThreadActivitySink } from "../src/sinks/CommentThreadActivitySink.js";
import * as writableSession from "../src/writableSession.js";

vi.mock("jingbong-opencode-runner");
vi.mock("jingbong-linear-event-transport");
vi.mock("../src/SharedApplicationServer.js");
vi.mock("../src/writableSession.js", async (importOriginal) => {
	const actual = (await importOriginal()) as typeof writableSession;
	return {
		...actual,
		publishWritableSessionChanges: vi.fn(),
	};
});

describe("EdgeWorker - GitHub PR sessions (Phase 5)", () => {
	let tmpRoot: string;
	let jingbongHome: string;
	let edgeWorker: EdgeWorker;
	let mockGitHubCommentService: any;
	let capturedOpenCodeConfigs: any[];
	let mockRepository: RepositoryConfig;

	function createPrCommentEvent(
		body: string,
		overrides: {
			eventType?:
				| "issue_comment"
				| "pull_request_review_comment"
				| "pull_request_review";
			deliveryId?: string;
			prNumber?: number;
			branchRef?: string;
			author?: string;
		} = {},
	): any {
		const eventType = overrides.eventType ?? "pull_request_review_comment";
		const prNumber = overrides.prNumber ?? 42;
		const branchRef = overrides.branchRef ?? "feature/external-pr";
		const author = overrides.author ?? "reviewer";
		const repository = {
			full_name: "testorg/my-repo",
			name: "my-repo",
			owner: { login: "testorg" },
		};

		if (eventType === "pull_request_review") {
			return {
				eventType,
				deliveryId: overrides.deliveryId ?? "delivery-review-001",
				payload: {
					action: "submitted",
					review: {
						id: 777,
						body,
						state: "changes_requested",
						html_url: `https://github.com/testorg/my-repo/pull/${prNumber}#pullrequestreview-777`,
						user: { login: author },
						submitted_at: "2026-12-11T10:30:00Z",
						commit_id: "abc123",
					},
					pull_request: {
						number: prNumber,
						title: "Fix failing tests",
						head: { ref: branchRef },
						base: { ref: "main" },
					},
					repository,
					sender: { login: author },
					installation: { id: 55555, node_id: "MDIzOk" },
				},
			};
		}

		if (eventType === "issue_comment") {
			return {
				eventType,
				deliveryId: overrides.deliveryId ?? "delivery-issue-comment-001",
				payload: {
					action: "created",
					comment: {
						id: 888,
						body,
						html_url: `https://github.com/testorg/my-repo/pull/${prNumber}#issuecomment-888`,
						user: { login: author },
					},
					issue: {
						number: prNumber,
						title: "Fix failing tests",
						pull_request: {
							url: `https://api.github.com/repos/testorg/my-repo/pulls/${prNumber}`,
						},
					},
					repository,
					sender: { login: author },
				},
			};
		}

		return {
			eventType: "pull_request_review_comment",
			deliveryId: overrides.deliveryId ?? "delivery-review-comment-001",
			payload: {
				action: "created",
				comment: {
					id: 999,
					body,
					html_url: `https://github.com/testorg/my-repo/pull/${prNumber}#discussion_r999`,
					user: { login: author },
				},
				pull_request: {
					number: prNumber,
					title: "Fix failing tests",
					head: { ref: branchRef },
					base: { ref: "main" },
				},
				repository,
				sender: { login: author },
			},
		};
	}

	beforeEach(() => {
		vi.clearAllMocks();
		capturedOpenCodeConfigs = [];
		delete process.env.GITHUB_BOT_USERNAME;
		tmpRoot = mkdtempSync(join(tmpdir(), "ew-github-pr-"));
		jingbongHome = join(tmpRoot, "cyrus-home");
		mkdirSync(jingbongHome, { recursive: true });

		mockRepository = {
			id: "test-repo",
			name: "my-repo",
			repositoryPath: join(tmpRoot, "repos", "my-repo"),
			workspaceBaseDir: join(jingbongHome, "worktrees"),
			baseBranch: "main",
			githubUrl: "https://github.com/testorg/my-repo",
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

		mockGitHubCommentService = {
			postIssueComment: vi.fn().mockResolvedValue(undefined),
			postReviewCommentReply: vi.fn().mockResolvedValue(undefined),
			addReaction: vi.fn().mockResolvedValue(undefined),
		};

		const config: EdgeWorkerConfig = {
			jingbongHome,
			defaultRunner: "opencode",
			repositories: [mockRepository],
			linearWorkspaces: {
				"ws-1": { linearToken: "linear-token" },
			},
		};

		edgeWorker = new EdgeWorker(config);
		(edgeWorker as any).gitHubCommentService = mockGitHubCommentService;
		(edgeWorker as any).resolveGitHubToken = vi
			.fn()
			.mockResolvedValue("ghs_test_token");
	});

	afterEach(() => {
		rmSync(tmpRoot, { recursive: true, force: true });
		vi.restoreAllMocks();
	});

	it("ignores unprompted PR comments and changes_requested reviews without @mention", async () => {
		const createCheckoutSpy = vi.spyOn(
			(edgeWorker as any).gitService,
			"createSessionCheckout",
		);

		await (edgeWorker as any).handleGitHubWebhook(
			createPrCommentEvent("Please fix the error handling", {
				eventType: "pull_request_review",
			}),
		);
		await (edgeWorker as any).handleGitHubWebhook(
			createPrCommentEvent("Looks good except line 12", {
				eventType: "pull_request_review_comment",
			}),
		);

		expect(createCheckoutSpy).not.toHaveBeenCalled();
		expect(mockGitHubCommentService.postIssueComment).not.toHaveBeenCalled();
		expect(
			mockGitHubCommentService.postReviewCommentReply,
		).not.toHaveBeenCalled();
		expect(OpenCodeRunner).not.toHaveBeenCalled();
	});

	it("creates a read-only session on an external PR when @mentioned and resumes it on subsequent mentions", async () => {
		const wtPath = join(jingbongHome, "worktrees", "my-repo-PR-42", "pr-42");
		const checkout: SessionCheckout = {
			mode: "readonly",
			repos: {
				"test-repo": { baseBranch: "feature/external-pr", commit: "1234567" },
			},
		};
		const workspace: Workspace = { path: wtPath, isGitWorktree: true };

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

		let turn = 0;
		vi.mocked(OpenCodeRunner).mockImplementation(function (
			this: any,
			config: any,
		) {
			capturedOpenCodeConfigs.push(config);
			let messages: any[] = [];
			Object.defineProperty(this, "constructor", {
				value: { name: "OpenCodeRunner" },
				configurable: true,
			});
			Object.assign(this, {
				supportsStreamingInput: false,
				isRunning: () => false,
				stop: vi.fn(),
				getMessages: () => messages,
				start: vi.fn().mockImplementation(async () => {
					turn += 1;
					const resultText =
						turn === 1
							? "This PR refactors the parser safely."
							: "Line 42 guards against null input.";
					messages = [
						{
							type: "system",
							subtype: "init",
							session_id: "oc-ext-pr-1",
							model: "openai/gpt-5",
							tools: [],
						},
						{
							type: "result",
							subtype: "success",
							result: resultText,
							is_error: false,
						},
					];
					for (const m of messages) config.onMessage?.(m);
					return { sessionId: "oc-ext-pr-1" };
				}),
			});
			return this;
		});

		// First mention creates a new read-only session checked out on the PR's headRef
		await (edgeWorker as any).handleGitHubWebhook(
			createPrCommentEvent("@jingbong summarize this PR", {
				eventType: "pull_request_review_comment",
				deliveryId: "deliv-1",
			}),
		);

		expect(createCheckoutSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				mode: "readonly",
				baseBranchOverrides: new Map([["test-repo", "feature/external-pr"]]),
			}),
		);
		expect(capturedOpenCodeConfigs).toHaveLength(1);
		expect(capturedOpenCodeConfigs[0].standalone).toBe(true);
		expect(capturedOpenCodeConfigs[0].disallowedTools).toEqual(
			expect.arrayContaining(["Edit", "Write", "NotebookEdit", "Bash"]),
		);
		expect(
			mockGitHubCommentService.postReviewCommentReply,
		).toHaveBeenCalledWith(
			expect.objectContaining({
				owner: "testorg",
				repo: "my-repo",
				pullNumber: 42,
				commentId: 999,
				body: "This PR refactors the parser safely.",
			}),
		);
		expect(removeWorktreeSpy).toHaveBeenCalledTimes(1);

		const recordedSessionId = edgeWorker.getSessionForPr("testorg/my-repo", 42);
		expect(recordedSessionId).toBeDefined();

		// Second mention on the same PR resumes the existing session
		await (edgeWorker as any).handleGitHubWebhook(
			createPrCommentEvent("@jingbong what does line 42 do?", {
				eventType: "pull_request_review_comment",
				deliveryId: "deliv-2",
			}),
		);

		expect(createCheckoutSpy).toHaveBeenCalledTimes(2);
		expect(createCheckoutSpy.mock.calls[1]![0]).toEqual(
			expect.objectContaining({
				mode: "readonly",
				existing: checkout,
			}),
		);
		expect(capturedOpenCodeConfigs).toHaveLength(2);
		expect(capturedOpenCodeConfigs[1].resumeSessionId).toBe("oc-ext-pr-1");
		expect(
			mockGitHubCommentService.postReviewCommentReply,
		).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				body: "Line 42 guards against null input.",
			}),
		);
		expect(removeWorktreeSpy).toHaveBeenCalledTimes(2);
	});

	it("resumes a Jingbong-created build PR session, syncs origin/<branch>, publishes via GitHub App, and does not cross-post to Linear", async () => {
		const wtPath = join(jingbongHome, "worktrees", "ENG-42", "build-c1");
		const checkout: SessionCheckout = {
			mode: "writable",
			repos: {
				"test-repo": {
					baseBranch: "main",
					branch: "jingbong/eng-42-fix",
					startCommit: "1111111",
				},
			},
		};
		const workspace: Workspace = { path: wtPath, isGitWorktree: true };

		// Pre-populate a restored build session owned by testorg/my-repo#99 with a Linear CommentThreadActivitySink
		const mockLinearCreateComment = vi.fn().mockResolvedValue({ id: "lin-1" });
		(edgeWorker as any).issueTrackers.set("ws-1", {
			createComment: mockLinearCreateComment,
			getPlatformType: () => "linear",
		});
		(edgeWorker as any).gitHubAppTokenProvider = {
			getToken: vi.fn().mockResolvedValue("ghs_app_token"),
			getTokenForRepo: vi.fn().mockResolvedValue("ghs_repo_token"),
		};

		edgeWorker.restoreMappings({
			agentSessions: {
				"skill-build-issue-1-c1": {
					id: "skill-build-issue-1-c1",
					type: "commentThread" as any,
					status: "complete" as any,
					context: "commentThread" as any,
					createdAt: 1,
					updatedAt: 2,
					issueId: "issue-1",
					issue: {
						id: "issue-1",
						identifier: "ENG-42",
						title: "Fix bug",
						branchName: "jingbong/eng-42-fix",
					},
					repositories: [
						{
							repositoryId: "test-repo",
							branchName: "jingbong/eng-42-fix",
							baseBranchName: "main",
						},
					],
					workspace,
					sessionKey: "build-c1",
					checkout,
					opencodeSessionId: "oc-build-99",
					commentThread: {
						workspaceId: "ws-1",
						issueId: "issue-1",
						rootCommentId: "lin-root",
					},
					openedPrs: {
						"test-repo": {
							slug: "testorg/my-repo",
							prNumber: 99,
							url: "https://github.com/testorg/my-repo/pull/99",
						},
					},
				},
			},
			agentSessionEntries: { "skill-build-issue-1-c1": [] },
			prToSession: { "testorg/my-repo#99": "skill-build-issue-1-c1" },
		});

		const syncSpy = vi
			.spyOn((edgeWorker as any).gitService, "syncSessionBranchFromOrigin")
			.mockResolvedValue({
				commit: "2222222",
				updated: true,
				diverged: false,
			});
		vi.spyOn(
			(edgeWorker as any).gitService,
			"createSessionCheckout",
		).mockImplementation(async () => {
			mkdirSync(wtPath, { recursive: true });
			return { workspace, checkout };
		});
		const removeWorktreeSpy = vi
			.spyOn((edgeWorker as any).gitService, "removeSessionWorktree")
			.mockResolvedValue(undefined);

		vi.mocked(OpenCodeRunner).mockImplementation(function (
			this: any,
			config: any,
		) {
			capturedOpenCodeConfigs.push(config);
			const messages = [
				{
					type: "system",
					subtype: "init",
					session_id: "oc-build-99",
					model: "openai/gpt-5",
					tools: [],
				},
				{
					type: "result",
					subtype: "success",
					result: "Added the null check and unit test.",
					is_error: false,
				},
			];
			Object.defineProperty(this, "constructor", {
				value: { name: "OpenCodeRunner" },
				configurable: true,
			});
			Object.assign(this, {
				supportsStreamingInput: false,
				isRunning: () => false,
				stop: vi.fn(),
				getMessages: () => messages,
				start: vi.fn().mockImplementation(async () => {
					for (const m of messages) config.onMessage?.(m);
					return { sessionId: "oc-build-99" };
				}),
			});
			return this;
		});

		vi.mocked(
			writableSession.publishWritableSessionChanges,
		).mockResolvedValueOnce({
			branch: "jingbong/eng-42-fix",
			prs: [
				{
					repoId: "test-repo",
					repoName: "my-repo",
					slug: "testorg/my-repo",
					branch: "jingbong/eng-42-fix",
					commit: "33333334444444",
					url: "https://github.com/testorg/my-repo/pull/99",
					prNumber: 99,
					isPublic: false,
					draft: false,
					created: false,
					failures: "",
				},
			],
			unchangedRepos: [],
			warnings: [],
			openedPrs: {
				"test-repo": {
					slug: "testorg/my-repo",
					prNumber: 99,
					url: "https://github.com/testorg/my-repo/pull/99",
				},
			},
		});

		await (edgeWorker as any).handleGitHubWebhook(
			createPrCommentEvent("@jingbong please add a null check", {
				eventType: "pull_request_review_comment",
				prNumber: 99,
				branchRef: "jingbong/eng-42-fix",
			}),
		);

		// Synced origin/<branch> before recreating worktree
		expect(syncSpy).toHaveBeenCalledWith(
			mockRepository.repositoryPath,
			"jingbong/eng-42-fix",
			expect.any(Object),
		);

		// Resumed the existing OpenCode session in isolated writable mode
		expect(capturedOpenCodeConfigs).toHaveLength(1);
		expect(capturedOpenCodeConfigs[0].resumeSessionId).toBe("oc-build-99");
		expect(capturedOpenCodeConfigs[0].standalone).toBe(true);
		expect(capturedOpenCodeConfigs[0].disallowedTools).toEqual(
			expect.arrayContaining(["Bash(git push:*)", "Bash(gh:*)"]),
		);

		// Published commit via GitHub App and replied on the GitHub PR review thread
		expect(writableSession.publishWritableSessionChanges).toHaveBeenCalledWith(
			expect.objectContaining({
				createPrs: false,
				existingPrs: {
					"test-repo": {
						slug: "testorg/my-repo",
						prNumber: 99,
						url: "https://github.com/testorg/my-repo/pull/99",
					},
				},
			}),
		);
		expect(
			mockGitHubCommentService.postReviewCommentReply,
		).toHaveBeenCalledWith(
			expect.objectContaining({
				pullNumber: 99,
				body: expect.stringContaining("pushed `3333333`"),
			}),
		);
		expect(
			mockGitHubCommentService.postReviewCommentReply.mock.calls[0]![0].body,
		).toContain("Added the null check and unit test.");

		// Never cross-posted to Linear, and restored the Linear sink afterwards
		expect(mockLinearCreateComment).not.toHaveBeenCalled();
		expect(
			(edgeWorker as any).agentSessionManager.getActivitySink(
				"skill-build-issue-1-c1",
			),
		).toBeInstanceOf(CommentThreadActivitySink);
		expect(removeWorktreeSpy).toHaveBeenCalledTimes(1);
	});

	it("queues a second mention on the same PR until the first turn finishes", async () => {
		const wtPath = join(jingbongHome, "worktrees", "my-repo-PR-42", "pr-42");
		vi.spyOn(
			(edgeWorker as any).gitService,
			"createSessionCheckout",
		).mockResolvedValue({
			workspace: { path: wtPath, isGitWorktree: true },
			checkout: {
				mode: "readonly",
				repos: {
					"test-repo": { baseBranch: "feature/external-pr", commit: "1234567" },
				},
			},
		});
		vi.spyOn(
			(edgeWorker as any).gitService,
			"removeSessionWorktree",
		).mockResolvedValue(undefined);

		let releaseFirst!: () => void;
		let started = 0;
		vi.mocked(OpenCodeRunner).mockImplementation(function (
			this: any,
			config: any,
		) {
			Object.defineProperty(this, "constructor", {
				value: { name: "OpenCodeRunner" },
				configurable: true,
			});
			const messages = [
				{
					type: "result",
					subtype: "success",
					result: "Done",
					is_error: false,
				},
			];
			Object.assign(this, {
				supportsStreamingInput: false,
				isRunning: () => false,
				stop: vi.fn(),
				getMessages: () => messages,
				start: vi.fn().mockImplementation(async () => {
					started += 1;
					if (started === 1) {
						await new Promise<void>((resolve) => {
							releaseFirst = resolve;
						});
					}
					for (const m of messages) config.onMessage?.(m);
					return { sessionId: `oc-${started}` };
				}),
			});
			return this;
		});

		const firstPromise = (edgeWorker as any).handleGitHubWebhook(
			createPrCommentEvent("@jingbong first", { deliveryId: "d1" }),
		);
		await vi.waitFor(() => expect(started).toBe(1));

		await (edgeWorker as any).handleGitHubWebhook(
			createPrCommentEvent("@jingbong second", { deliveryId: "d2" }),
		);
		expect(started).toBe(1);
		expect(mockGitHubCommentService.postIssueComment).toHaveBeenCalledWith(
			expect.objectContaining({
				body: expect.stringContaining("queued"),
			}),
		);

		releaseFirst();
		await firstPromise;
		await vi.waitFor(() => expect(started).toBe(2));
	});
});

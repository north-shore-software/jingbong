import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LinearIssueTrackerService } from "jingbong-linear-event-transport";
import { createLogger, type RepositoryConfig } from "jingbong-shared";
import { describe, expect, it, vi } from "vitest";
import {
	buildReadonlySkillPrompt,
	CommentModeHandler,
	stripRepoTags,
} from "../../src/comment-mode/CommentModeHandler.js";

const BOT = "bot-1";

const repo = (name: string, workspace = "ws-1") =>
	({
		id: `id-${name}`,
		name,
		baseBranch: "main",
		linearWorkspaceId: workspace,
		githubUrl: `https://github.com/acme/${name}`,
	}) as RepositoryConfig;
const REPOS = [repo("spock"), repo("mountaineer"), repo("kalaido", "ws-2")];

function setup({
	awaitingAnswer = false,
	threadSessions = {} as Record<string, string>,
	existingSessions = {} as Record<string, { id: string }>,
	routed = { repositories: [REPOS[0]!] } as {
		repositories: RepositoryConfig[];
		baseBranchOverrides?: Map<string, string>;
		routingMethod?: string;
	} | null,
} = {}) {
	const tracker = Object.create(
		LinearIssueTrackerService.prototype,
	) as LinearIssueTrackerService;
	const createReaction = vi.fn().mockResolvedValue({});
	const createComment = vi.fn().mockResolvedValue({ id: "reply-1" });
	const updateIssue = vi.fn().mockResolvedValue({});
	const rawRequest = vi.fn().mockResolvedValue({
		data: {
			issue: {
				creator: { name: "Alice" },
				comments: {
					pageInfo: { hasNextPage: false, endCursor: null },
					nodes: [],
				},
			},
		},
	});
	Object.assign(tracker, {
		fetchCurrentUser: vi.fn().mockResolvedValue({ id: BOT }),
		fetchIssue: vi.fn().mockResolvedValue({
			id: "issue-1",
			identifier: "DEF-1",
			title: "Add export",
			description: "",
			createdAt: new Date("2026-10-01T00:00:00Z"),
			url: "https://linear.app/acme/issue/DEF-1",
			team: Promise.resolve({ id: "t1", key: "DEF", name: "Default" }),
			project: Promise.resolve({ name: "Into the Matrix" }),
		}),
		createComment,
		updateIssue,
		fetchUser: vi
			.fn()
			.mockResolvedValue({ id: "u1", name: "Alice", email: "a@example.com" }),
		getClient: () => ({ createReaction, client: { rawRequest } }),
	});
	const sessions = {
		getTracker: () => tracker,
		getSession: vi.fn((id: string) => existingSessions[id] as any),
		getSessionForThread: vi.fn((rootId: string) => threadSessions[rootId]),
		awaitingAnswer: vi.fn().mockReturnValue(awaitingAnswer),
		startSession: vi.fn().mockResolvedValue(undefined),
		promptSession: vi.fn().mockResolvedValue(undefined),
		routeRepositories: vi.fn().mockResolvedValue(routed),
		pinRepositories: vi.fn().mockResolvedValue(undefined),
	};
	const jingbongHome = mkdtempSync(join(tmpdir(), "comment-mode-"));
	const handler = new CommentModeHandler(
		{
			logger: createLogger({ component: "test" }),
			jingbongHome,
			opencodeDefaultModel: () => undefined,
			gitHubAppTokenProvider: () => null,
		},
		sessions,
	);
	return {
		handler,
		sessions,
		tracker,
		createReaction,
		createComment,
		updateIssue,
		rawRequest,
	};
}

const commentWebhook = (body: string, extra: Record<string, unknown> = {}) => ({
	type: "Comment",
	action: "create",
	organizationId: "ws-1",
	actor: { id: "u1", type: "user", name: "Alice" },
	data: {
		id: "c1",
		issueId: "issue-1",
		body,
		userId: "u1",
		createdAt: "2026-10-29T00:00:00.000Z",
		...extra,
	},
});

describe("CommentModeHandler", () => {
	it("starts a read-only comment session for a mention and reacts 👀", async () => {
		const { handler, sessions, createReaction } = setup();

		expect(
			await handler.handleWebhook(commentWebhook("@jingbong fix the bug"), []),
		).toBe(true);

		expect(createReaction).toHaveBeenCalledWith({
			commentId: "c1",
			emoji: "eyes",
		});
		const [request] = sessions.startSession.mock.calls[0]!;
		expect(request.sessionId).toBe("comment-issue-1-c1");
		expect(request.sessionKey).toBe("c1");
		expect(request.mode).toBe("readonly");
		expect(request.rootCommentId).toBe("c1");
		expect(request.repositories).toEqual([REPOS[0]]);
		expect(request.prompt).toMatch(/^fix the bug\n\n<reply_rules>/);
		expect(request.prompt).toContain("Do not change the issue's status");
	});

	it("continues the thread's mapped session for a mention in a reply", async () => {
		const { handler, sessions } = setup({
			threadSessions: { root: "skill-opt-issue-1-origin" },
			existingSessions: {
				"skill-opt-issue-1-origin": { id: "skill-opt-issue-1-origin" },
			},
		});

		await handler.handleWebhook(
			commentWebhook("@jingbong also add tests", {
				id: "c2",
				parentId: "root",
			}),
			[],
		);

		const [request] = sessions.promptSession.mock.calls[0]!;
		expect(request.sessionId).toBe("skill-opt-issue-1-origin");
		expect(request.rootCommentId).toBe("root");
		expect(request.commentId).toBe("c2");
		expect(request.prompt).toMatch(/^also add tests/);
	});

	it("starts a read-only session for cp with openQuestionThreads and does not hijack an existing thread's session", async () => {
		const { handler, sessions } = setup({
			threadSessions: { root: "comment-issue-1-root" },
			existingSessions: {
				"comment-issue-1-root": { id: "comment-issue-1-root" },
			},
		});

		await handler.handleWebhook(
			commentWebhook("@jingbong cp focus on auth", {
				id: "c-cp",
				parentId: "root",
			}),
			REPOS,
		);

		expect(sessions.promptSession).not.toHaveBeenCalled();
		expect(sessions.startSession).toHaveBeenCalledTimes(1);
		const [request] = sessions.startSession.mock.calls[0]!;
		expect(request.sessionId).toBe("skill-cp-issue-1-c-cp");
		expect(request.sessionKey).toBe("cp-c-cp");
		expect(request.mode).toBe("readonly");
		expect(request.rootCommentId).toBe("root");
		expect(request.bindThread).toBe(false);
		expect(request.nudgeOnEmptyResponse).toBe(true);
		expect(request.outputShaping?.splitReplies).toBe(true);
		expect(request.outputShaping?.newThread).toBe(false);
		expect(request.outputShaping?.openQuestionThreads).toBeDefined();

		const built = await request.buildInitialPrompt!(
			{
				mode: "readonly",
				repos: { "id-spock": { baseBranch: "main", commit: "abcdef123456" } },
			},
			{ path: "/tmp/wt", isGitWorktree: true },
		);
		expect(built.userPrompt).toContain('<skill name="cp">');
		expect(built.userPrompt).toContain("<requester_guidance>\nfocus on auth");
		expect(built.userPrompt).toContain("<issue>");
		expect(built.userPrompt).toContain(
			"a read-only checkout of spock at main (commit abcdef123456)",
		);
	});

	it("starts a thread:new read-only session for opt and rejects missing args outside a thread", async () => {
		const { handler, sessions, createComment } = setup();

		// Top-level opt with no args asks for arguments instead of starting a session
		await handler.handleWebhook(
			commentWebhook("@jingbong opt", { id: "c-empty" }),
			REPOS,
		);
		expect(sessions.startSession).not.toHaveBeenCalled();
		expect(createComment).toHaveBeenCalledWith("issue-1", {
			body: "⚠️ `opt` needs something to work on: add it after the skill name.",
			parentId: "c-empty",
		});

		// opt inside a thread with no explicit args uses the thread as <discussion>
		await handler.handleWebhook(
			commentWebhook("@jingbong opt", { id: "c-opt", parentId: "thread-1" }),
			REPOS,
		);
		expect(sessions.startSession).toHaveBeenCalledTimes(1);
		const [request] = sessions.startSession.mock.calls[0]!;
		expect(request.sessionId).toBe("skill-opt-issue-1-c-opt");
		expect(request.mode).toBe("readonly");
		expect(request.rootCommentId).toBeUndefined();
		expect(request.bindThread).toBe(false);
		expect(request.outputShaping?.newThread).toBe(true);
		expect(request.outputShaping?.errorParentId).toBe("thread-1");

		const built = await request.buildInitialPrompt!(
			{
				mode: "readonly",
				repos: { "id-spock": { baseBranch: "main", commit: "1234567" } },
			},
			{ path: "/tmp/wt", isGitWorktree: true },
		);
		expect(built.userPrompt).toContain('<skill name="opt">');
		expect(built.userPrompt).toContain("<discussion>");
	});

	it("starts a read-only opt session with quotedPrefix for a 🤔 reaction", async () => {
		const { handler, sessions, rawRequest } = setup();
		rawRequest.mockResolvedValueOnce({
			data: {
				comment: {
					id: "c-q",
					body: "**Open question** · from checkpoint\n\nShould we cache tokens?",
					createdAt: "2026-10-29T00:00:00.000Z",
					parent: null,
					issue: { id: "issue-1" },
					reactions: [
						{ emoji: "thinking_face", user: { name: "Alice", app: false } },
					],
				},
			},
		});

		await handler.handleWebhook(
			{
				type: "AppUserNotification",
				organizationId: "ws-1",
				notification: {
					type: "issueCommentReaction",
					commentId: "c-q",
					reactionEmoji: "thinking_face",
				},
			},
			REPOS,
		);
		// optFromReaction is kicked off async; flush microtasks
		await vi.waitFor(() => {
			expect(sessions.startSession).toHaveBeenCalledTimes(1);
		});

		const [request] = sessions.startSession.mock.calls[0]!;
		expect(request.sessionId).toBe("skill-opt-issue-1-c-q");
		expect(request.mode).toBe("readonly");
		expect(request.rootCommentId).toBeUndefined();
		expect(request.outputShaping?.newThread).toBe(true);
		expect(request.outputShaping?.quotedPrefix).toBe(
			"> Should we cache tokens?\n\n",
		);
	});

	it("fails build cleanly when GitHub App credentials are missing", async () => {
		const { handler, sessions, createComment } = setup();

		await handler.handleWebhook(
			commentWebhook("@jingbong build", { id: "c-build" }),
			REPOS,
		);

		expect(sessions.startSession).not.toHaveBeenCalled();
		expect(createComment).toHaveBeenCalledWith("issue-1", {
			parentId: "c-build",
			body: expect.stringContaining("couldn't get a GitHub App token"),
		});
	});

	it("ignores comments without the mention, and the bot's own comments", async () => {
		const { handler, sessions } = setup();

		await handler.handleWebhook(commentWebhook("just chatting"), []);
		await handler.handleWebhook(
			commentWebhook("@jingbong hi", { userId: BOT }),
			[],
		);

		expect(sessions.startSession).not.toHaveBeenCalled();
		expect(sessions.promptSession).not.toHaveBeenCalled();
	});

	it("takes an answer to the bot's own question without a mention", async () => {
		const { handler, sessions } = setup({
			awaitingAnswer: true,
			threadSessions: { c1: "comment-issue-1-c1" },
		});

		await handler.handleWebhook(commentWebhook("Option B"), []);

		const [request] = sessions.promptSession.mock.calls[0]!;
		expect(request.sessionId).toBe("comment-issue-1-c1");
		expect(request.prompt).toBe("Option B");
	});

	it("says it doesn't know the repository, then carries on after @jingbong repo", async () => {
		const { handler, sessions, tracker, createComment, updateIssue } = setup({
			routed: null,
		});

		await handler.handleWebhook(commentWebhook("@jingbong fix the bug"), REPOS);

		expect(sessions.startSession).not.toHaveBeenCalled();
		const [, held] = createComment.mock.calls[0]!;
		expect(held.parentId).toBe("c1");
		expect(held.body).toContain("**Into the Matrix** isn't mapped");
		expect(held.body).toContain("`spock`, `mountaineer`");
		expect(held.body).not.toContain("kalaido");

		vi.mocked(tracker.fetchIssue).mockResolvedValue({
			id: "issue-1",
			identifier: "DEF-1",
			description: "Some text [repo=old]",
			team: Promise.resolve({ id: "t1", key: "DEF", name: "Default" }),
			project: Promise.resolve(undefined),
		} as never);
		sessions.routeRepositories.mockResolvedValue({ repositories: [REPOS[1]!] });
		await handler.handleWebhook(
			commentWebhook("@jingbong repo Mountaineer", {
				id: "c2",
				parentId: "c1",
			}),
			REPOS,
		);

		expect(updateIssue).toHaveBeenCalledWith("issue-1", {
			description: "Some text\n\n[repo=mountaineer]",
		});
		expect(sessions.pinRepositories).toHaveBeenCalledWith("issue-1", [
			REPOS[1],
		]);
		expect(createComment.mock.calls[1]![1].body).toContain(
			"now uses `mountaineer`",
		);
		const [request] = sessions.startSession.mock.calls[0]!;
		expect(request.sessionId).toBe("comment-issue-1-c1");
		expect(request.repositories).toEqual([REPOS[1]]);
	});

	it("refuses a repo command naming another workspace's repository", async () => {
		const { handler, sessions, createComment, updateIssue } = setup();

		await handler.handleWebhook(
			commentWebhook("@jingbong repo kalaido"),
			REPOS,
		);

		expect(updateIssue).not.toHaveBeenCalled();
		expect(sessions.pinRepositories).not.toHaveBeenCalled();
		expect(createComment.mock.calls[0]![1].body).toContain(
			"No repository called `kalaido`",
		);
	});

	it("leaves other webhooks to the EdgeWorker", async () => {
		const { handler } = setup();
		expect(
			await handler.handleWebhook({ type: "Issue", action: "update" }, []),
		).toBe(false);
	});
});

describe("buildReadonlySkillPrompt", () => {
	it("lists subfolders for multi-repo checkouts", () => {
		const prompt = buildReadonlySkillPrompt({
			issue: {
				identifier: "DEF-1",
				title: "Multi",
				description: "Desc",
				createdAt: new Date("2026-10-01T00:00:00Z"),
			} as any,
			skill: {
				name: "cp",
				text: "Skill body",
				readonly: true,
				build: false,
				argsRequired: false,
				newThread: false,
				openQuestionThreads: true,
				threadContext: false,
				args: "",
				discussion: null,
			},
			repos: [REPOS[0]!, REPOS[1]!],
			checkout: {
				mode: "readonly",
				repos: {
					"id-spock": { baseBranch: "main", commit: "aaaa111" },
					"id-mountaineer": { baseBranch: "dev", commit: "bbbb222" },
				},
			},
			creatorName: "Alice",
			comments: [],
			botId: BOT,
			commentId: "c1",
		});

		expect(prompt).toContain("- spock/: spock at main (commit aaaa111)");
		expect(prompt).toContain(
			"- mountaineer/: mountaineer at dev (commit bbbb222)",
		);
		expect(prompt).toContain("start its path with the repository folder");
	});
});

describe("stripRepoTags", () => {
	it("removes bracketed, escaped and bare routing tags", () => {
		expect(
			stripRepoTags(
				"Intro \\[repo=a\\] text\n[repo=b#dev]\nrepos=c,d\nKeep repo/path",
			),
		).toBe("Intro  text\n\n\nKeep repo/path");
	});
});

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
import type { EdgeWorkerConfig } from "../src/types.js";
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

describe("EdgeWorker writable build sessions (Phase 4)", () => {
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
		tmpRoot = mkdtempSync(join(tmpdir(), "ew-build-session-"));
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

		const config: EdgeWorkerConfig = {
			jingbongHome,
			defaultRunner: "opencode",
			repositories: [repo],
			linearWorkspaces: {
				"ws-1": { linearToken: "linear-token" },
			},
		};
		edgeWorker = new EdgeWorker(config);
		(edgeWorker as any).gitHubAppTokenProvider = {
			getToken: vi.fn().mockResolvedValue("ghs_app_token"),
			getTokenForRepo: vi.fn().mockResolvedValue("ghs_repo_token"),
		};

		mockIssue = {
			id: "issue-1",
			identifier: "ENG-42",
			title: "Add export command",
			description: "Add CSV export",
			url: "https://linear.app/acme/issue/ENG-42",
			branchName: "louis/eng-42-add-export",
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
				body: "Also handle empty input",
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

	it("runs build in isolated writable mode, nudges malformed JSON, publishes PR, persists prToSession, and resumes on follow-up", async () => {
		const wtPath = join(jingbongHome, "worktrees", "ENG-42", "build-c1");
		const checkout: SessionCheckout = {
			mode: "writable",
			repos: {
				"repo-1": {
					baseBranch: "main",
					branch: "jingbong/eng-42-add-export",
					startCommit: "11111112222222",
				},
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
		const removeWorktreeSpy = vi
			.spyOn((edgeWorker as any).gitService, "removeSessionWorktree")
			.mockImplementation(async (p: string) => {
				rmSync(p, { recursive: true, force: true });
			});

		let callCount = 0;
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
					callCount += 1;
					running = true;
					config.onMessage?.({
						type: "system",
						subtype: "init",
						session_id: "oc-build-1",
						model: "openai/gpt-5",
						tools: [],
					});
					const text =
						callCount === 1
							? "Forgot JSON on first try"
							: callCount === 2
								? JSON.stringify({
										summary: "Implemented CSV export.",
										assumptions: ["UTF-8 output"],
										repos: {
											alpha: {
												title: "Add CSV export",
												summary: "Adds export command",
												checksPassed: true,
												testing: "pnpm test passed",
											},
										},
									})
								: "Handled empty input gracefully.";
					config.onMessage?.({
						type: "result",
						subtype: "success",
						result: text,
						is_error: false,
					});
					running = false;
					return { sessionId: "oc-build-1" };
				}),
			});
			return this;
		});

		const publishMock = vi.mocked(
			writableSession.publishWritableSessionChanges,
		);
		publishMock.mockResolvedValueOnce({
			branch: "jingbong/eng-42-add-export",
			prs: [
				{
					repoId: "repo-1",
					repoName: "alpha",
					slug: "acme/alpha",
					branch: "jingbong/eng-42-add-export",
					commit: "aaaaaaa1111111",
					url: "https://github.com/acme/alpha/pull/42",
					prNumber: 42,
					isPublic: false,
					draft: false,
					created: true,
					failures: "",
				},
			],
			unchangedRepos: [],
			warnings: [],
			openedPrs: {
				"repo-1": {
					slug: "acme/alpha",
					prNumber: 42,
					url: "https://github.com/acme/alpha/pull/42",
				},
			},
		});

		await edgeWorker.startSession({
			sessionId: "skill-build-issue-1-c1",
			sessionKey: "build-c1",
			mode: "writable",
			workspaceId: "ws-1",
			issue: mockIssue,
			rootCommentId: "c1",
			commentId: "c1",
			prompt: "",
			repositories: [repo],
			writableProfile: "build",
			writableRepoMetadata: [{ repo, slug: "acme/alpha", isPublic: false }],
			outputShaping: {
				errorPrefix: "`build` failed: ",
				errorParentId: "c1",
			},
			buildInitialPrompt: async () => ({ userPrompt: "Build ENG-42" }),
		});

		// Does not pollute worktree with .claude/settings.local.json
		expect(existsSync(join(wtPath, ".claude", "settings.local.json"))).toBe(
			false,
		);

		// 1 initial run + 1 nudge for malformed JSON = 2 runner invocations
		expect(capturedOpenCodeConfigs).toHaveLength(2);
		expect(capturedOpenCodeConfigs[0].standalone).toBe(true);
		expect(capturedOpenCodeConfigs[0].disallowedTools).toEqual(
			expect.arrayContaining(["Bash(git push:*)", "Bash(gh:*)"]),
		);
		expect(capturedOpenCodeConfigs[0].mcpConfig).toBeUndefined();
		expect(capturedOpenCodeConfigs[1].resumeSessionId).toBe("oc-build-1");

		// Raw JSON was NOT posted; formatted build summary WAS posted once
		expect(mockCreateComment).toHaveBeenCalledTimes(1);
		expect(mockCreateComment.mock.calls[0]![1].body).toContain(
			"https://github.com/acme/alpha/pull/42",
		);
		expect(mockCreateComment.mock.calls[0]![1].body).toContain(
			"Implemented CSV export.",
		);

		// PR -> session mapping persisted and lookup works case-insensitively
		expect(edgeWorker.getSessionForPr("Acme/Alpha", 42)).toBe(
			"skill-build-issue-1-c1",
		);
		const serialized = edgeWorker.serializeMappings();
		expect(serialized.prToSession).toEqual({
			"acme/alpha#42": "skill-build-issue-1-c1",
		});
		expect(removeWorktreeSpy).toHaveBeenCalledTimes(1);

		// Follow-up in the build thread publishes an update to the existing PR
		publishMock.mockResolvedValueOnce({
			branch: "jingbong/eng-42-add-export",
			prs: [
				{
					repoId: "repo-1",
					repoName: "alpha",
					slug: "acme/alpha",
					branch: "jingbong/eng-42-add-export",
					commit: "bbbbbbb2222222",
					url: "https://github.com/acme/alpha/pull/42",
					prNumber: 42,
					isPublic: false,
					draft: false,
					created: false,
					failures: "",
				},
			],
			unchangedRepos: [],
			warnings: [],
			openedPrs: {
				"repo-1": {
					slug: "acme/alpha",
					prNumber: 42,
					url: "https://github.com/acme/alpha/pull/42",
				},
			},
		});

		await edgeWorker.promptSession({
			sessionId: "skill-build-issue-1-c1",
			workspaceId: "ws-1",
			issue: mockIssue,
			rootCommentId: "c1",
			commentId: "c-2",
			prompt: "Also handle empty input",
		});

		expect(publishMock).toHaveBeenCalledTimes(2);
		expect(publishMock.mock.calls[1]![0].existingPrs).toEqual({
			"repo-1": {
				slug: "acme/alpha",
				prNumber: 42,
				url: "https://github.com/acme/alpha/pull/42",
			},
		});
		expect(mockCreateComment).toHaveBeenCalledTimes(2);
		expect(mockCreateComment.mock.calls[1]![1].body).toContain(
			"pushed `bbbbbbb` to https://github.com/acme/alpha/pull/42",
		);
		expect(mockCreateComment.mock.calls[1]![1].body).toContain(
			"Handled empty input gracefully.",
		);
		expect(removeWorktreeSpy).toHaveBeenCalledTimes(2);
	});
});

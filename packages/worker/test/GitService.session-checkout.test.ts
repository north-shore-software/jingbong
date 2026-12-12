import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Issue, RepositoryConfig } from "jingbong-shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitService } from "../src/GitService.js";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	}).trim();
}

interface RepoFixture {
	barePath: string;
	localPath: string;
	pusherPath: string;
	config: RepositoryConfig;
	/** Commit and push a file change directly to the bare remote from an independent clone. */
	pushRemoteCommit: (
		branch: string,
		fileName: string,
		content: string,
		message?: string,
	) => string;
}

describe("GitService.createSessionCheckout (real git)", () => {
	let tmpRoot: string;
	let jingbongHome: string;
	let worktreesDir: string;
	let gitService: GitService;

	const silentLogger: any = {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
		withContext: vi.fn().mockReturnThis(),
	};

	function createRepoFixture(
		id: string,
		name: string,
		baseBranch = "main",
	): RepoFixture {
		const barePath = join(tmpRoot, "remotes", `${name}.git`);
		const localPath = join(tmpRoot, "repos", name);
		const pusherPath = join(tmpRoot, "pushers", name);

		mkdirSync(barePath, { recursive: true });
		git(barePath, ["init", "--bare", "--initial-branch", baseBranch]);

		// Seed the bare remote via the pusher clone
		git(tmpRoot, ["clone", barePath, pusherPath]);
		git(pusherPath, ["checkout", "-b", baseBranch]);
		writeFileSync(join(pusherPath, "README.md"), `# ${name}\ninitial\n`);
		git(pusherPath, ["add", "README.md"]);
		git(pusherPath, ["commit", "-m", "initial commit"]);
		git(pusherPath, ["push", "-u", "origin", baseBranch]);

		// Clone the persistent local checkout used by GitService
		git(tmpRoot, ["clone", barePath, localPath]);

		const pushRemoteCommit = (
			branch: string,
			fileName: string,
			content: string,
			message = `update ${fileName}`,
		): string => {
			// Switch to or create the branch in pusherPath
			try {
				git(pusherPath, ["checkout", branch]);
			} catch {
				git(pusherPath, ["checkout", "-b", branch]);
			}
			writeFileSync(join(pusherPath, fileName), content);
			git(pusherPath, ["add", fileName]);
			git(pusherPath, ["commit", "-m", message]);
			git(pusherPath, ["push", "-u", "origin", branch]);
			return git(pusherPath, ["rev-parse", "HEAD"]);
		};

		const config: RepositoryConfig = {
			id,
			name,
			repositoryPath: localPath,
			workspaceBaseDir: worktreesDir,
			baseBranch,
		};

		return { barePath, localPath, pusherPath, config, pushRemoteCommit };
	}

	function makeIssue(overrides: Partial<Issue> = {}): Issue {
		return {
			id: "issue-1",
			identifier: "ENG-42",
			title: "Add session checkouts",
			description: undefined,
			url: "https://linear.app/test/issue/ENG-42",
			branchName: "louis/eng-42-add-session-checkouts",
			assigneeId: undefined,
			stateId: undefined,
			teamId: undefined,
			labelIds: [],
			priority: 0,
			createdAt: new Date(),
			updatedAt: new Date(),
			archivedAt: undefined,
			state: Promise.resolve(undefined),
			assignee: Promise.resolve(undefined),
			team: Promise.resolve(undefined),
			parent: Promise.resolve(undefined),
			project: Promise.resolve(undefined),
			labels: () => Promise.resolve({ nodes: [] }),
			comments: () => Promise.resolve({ nodes: [] }),
			attachments: () => Promise.resolve({ nodes: [] }),
			children: () => Promise.resolve({ nodes: [] }),
			inverseRelations: () => Promise.resolve({ nodes: [] }),
			update: () => Promise.resolve({ success: true }),
			...overrides,
		} as unknown as Issue;
	}

	beforeEach(() => {
		tmpRoot = mkdtempSync(join(tmpdir(), "jingbong-gitservice-test-"));
		jingbongHome = join(tmpRoot, "cyrus-home");
		worktreesDir = join(jingbongHome, "worktrees");
		mkdirSync(worktreesDir, { recursive: true });
		gitService = new GitService({ jingbongHome }, silentLogger);
	});

	afterEach(() => {
		rmSync(tmpRoot, { recursive: true, force: true });
	});

	it("creates a read-only detached checkout at fresh origin tip and skips setup/worktreeinclude", async () => {
		const fixture = createRepoFixture("repo-1", "alpha");
		// Add .gitignore + .worktreeinclude + secret file in local repo
		writeFileSync(join(fixture.localPath, ".gitignore"), ".env.local\n");
		writeFileSync(join(fixture.localPath, ".worktreeinclude"), ".env.local\n");
		writeFileSync(join(fixture.localPath, ".env.local"), "SECRET=1\n");

		// Push a newer commit with a jingbong-setup.sh to origin/main (local checkout stays behind)
		writeFileSync(
			join(fixture.pusherPath, "jingbong-setup.sh"),
			"#!/usr/bin/env bash\necho ran > setup-marker.txt\n",
		);
		chmodSync(join(fixture.pusherPath, "jingbong-setup.sh"), 0o755);
		git(fixture.pusherPath, ["add", "jingbong-setup.sh"]);
		git(fixture.pusherPath, ["commit", "-m", "add setup script"]);
		git(fixture.pusherPath, ["push", "origin", "main"]);
		const latestRemoteSha = git(fixture.pusherPath, ["rev-parse", "HEAD"]);

		const issue = makeIssue();
		const { workspace, checkout } = await gitService.createSessionCheckout({
			sessionKey: "abc12345",
			issue,
			repositories: [fixture.config],
			mode: "readonly",
		});

		expect(workspace.path).toBe(join(worktreesDir, "ENG-42", "abc12345"));
		expect(workspace.isGitWorktree).toBe(true);
		expect(workspace.repoPaths).toBeUndefined();
		expect(workspace.resolvedBaseBranches?.["repo-1"]).toEqual({
			branch: "main",
			source: "default",
		});
		expect(checkout).toEqual({
			mode: "readonly",
			repos: {
				"repo-1": { baseBranch: "main", commit: latestRemoteSha },
			},
		});

		// Detached HEAD at the freshly fetched remote commit
		expect(git(workspace.path, ["rev-parse", "HEAD"])).toBe(latestRemoteSha);
		expect(git(workspace.path, ["branch", "--show-current"])).toBe("");
		// Read-only skips setup scripts and .worktreeinclude
		expect(existsSync(join(workspace.path, "setup-marker.txt"))).toBe(false);
		expect(existsSync(join(workspace.path, ".env.local"))).toBe(false);
	});

	it("pins read-only follow-ups to the recorded commit even after removal and remote advances", async () => {
		const fixture = createRepoFixture("repo-1", "alpha");
		const initialSha = fixture.pushRemoteCommit("main", "v.txt", "v1\n");
		const issue = makeIssue();

		const first = await gitService.createSessionCheckout({
			sessionKey: "ro-1",
			issue,
			repositories: [fixture.config],
			mode: "readonly",
		});
		expect(first.checkout).toEqual({
			mode: "readonly",
			repos: { "repo-1": { baseBranch: "main", commit: initialSha } },
		});

		// Advance origin/main
		const newerSha = fixture.pushRemoteCommit("main", "v.txt", "v2\n");
		expect(newerSha).not.toBe(initialSha);

		// Follow-up while worktree is still on disk: reuses at v1
		const reused = await gitService.createSessionCheckout({
			sessionKey: "ro-1",
			issue,
			repositories: [fixture.config],
			mode: "readonly",
			existing: first.checkout,
		});
		expect(reused.workspace.path).toBe(first.workspace.path);
		expect(readFileSync(join(reused.workspace.path, "v.txt"), "utf8")).toBe(
			"v1\n",
		);

		// Remove worktree after run, then follow up again: recreates at recorded commit (v1)
		await gitService.removeSessionWorktree(first.workspace.path);
		expect(existsSync(first.workspace.path)).toBe(false);

		const recreated = await gitService.createSessionCheckout({
			sessionKey: "ro-1",
			issue,
			repositories: [fixture.config],
			mode: "readonly",
			existing: first.checkout,
		});
		expect(recreated.checkout).toEqual(first.checkout);
		expect(git(recreated.workspace.path, ["rev-parse", "HEAD"])).toBe(
			initialSha,
		);
		expect(readFileSync(join(recreated.workspace.path, "v.txt"), "utf8")).toBe(
			"v1\n",
		);

		// A new session (different sessionKey, no existing) takes the new snapshot (v2)
		const fresh = await gitService.createSessionCheckout({
			sessionKey: "ro-2",
			issue,
			repositories: [fixture.config],
			mode: "readonly",
		});
		expect(fresh.checkout).toEqual({
			mode: "readonly",
			repos: { "repo-1": { baseBranch: "main", commit: newerSha } },
		});
		expect(readFileSync(join(fresh.workspace.path, "v.txt"), "utf8")).toBe(
			"v2\n",
		);
	});

	it("creates a writable session with unique jingbong/<stem> branch, worktreeinclude, and setup script", async () => {
		const fixture = createRepoFixture("repo-1", "alpha");
		writeFileSync(join(fixture.pusherPath, ".gitignore"), ".env.local\n");
		writeFileSync(join(fixture.pusherPath, ".worktreeinclude"), ".env.local\n");
		writeFileSync(
			join(fixture.pusherPath, "jingbong-setup.sh"),
			"#!/usr/bin/env bash\necho setup-ok > setup-marker.txt\n",
		);
		chmodSync(join(fixture.pusherPath, "jingbong-setup.sh"), 0o755);
		git(fixture.pusherPath, [
			"add",
			".gitignore",
			".worktreeinclude",
			"jingbong-setup.sh",
		]);
		git(fixture.pusherPath, ["commit", "-m", "add config and setup"]);
		git(fixture.pusherPath, ["push", "origin", "main"]);
		const remoteHead = git(fixture.pusherPath, ["rev-parse", "HEAD"]);

		// Put ignored file in local repo checkout so WorktreeIncludeService copies it
		writeFileSync(join(fixture.localPath, ".env.local"), "LOCAL_VAR=42\n");
		// Refresh .gitignore / .worktreeinclude in local repo so git check-ignore matches
		git(fixture.localPath, ["pull", "--ff-only", "origin", "main"]);

		const issue = makeIssue();
		const { workspace, checkout } = await gitService.createSessionCheckout({
			sessionKey: "wr-1",
			issue,
			repositories: [fixture.config],
			mode: "writable",
		});

		expect(checkout).toEqual({
			mode: "writable",
			repos: {
				"repo-1": {
					baseBranch: "main",
					branch: "jingbong/eng-42-add-session-checkouts",
					startCommit: remoteHead,
				},
			},
		});
		expect(git(workspace.path, ["branch", "--show-current"])).toBe(
			"jingbong/eng-42-add-session-checkouts",
		);
		expect(readFileSync(join(workspace.path, ".env.local"), "utf8")).toBe(
			"LOCAL_VAR=42\n",
		);
		expect(readFileSync(join(workspace.path, "setup-marker.txt"), "utf8")).toBe(
			"setup-ok\n",
		);
	});

	it("avoids local, remote, and concurrent in-flight branch collisions with -2, -3 suffixes", async () => {
		const fixture = createRepoFixture("repo-1", "alpha");
		const issue = makeIssue({ branchName: "" }); // falls back to identifier: jingbong/ENG-42

		// Pre-create local branch jingbong/ENG-42
		git(fixture.localPath, ["branch", "jingbong/ENG-42"]);
		// Pre-create remote-only branch jingbong/ENG-42-2
		fixture.pushRemoteCommit("jingbong/ENG-42-2", "remote.txt", "taken\n");
		// Switch pusher back to main
		git(fixture.pusherPath, ["checkout", "main"]);

		// Launch two writable checkouts concurrently for the same issue
		const [resA, resB] = await Promise.all([
			gitService.createSessionCheckout({
				sessionKey: "conc-a",
				issue,
				repositories: [fixture.config],
				mode: "writable",
			}),
			gitService.createSessionCheckout({
				sessionKey: "conc-b",
				issue,
				repositories: [fixture.config],
				mode: "writable",
			}),
		]);

		const branches = [
			resA.checkout.mode === "writable"
				? resA.checkout.repos["repo-1"]!.branch
				: "",
			resB.checkout.mode === "writable"
				? resB.checkout.repos["repo-1"]!.branch
				: "",
		].sort();

		expect(branches).toEqual(["jingbong/ENG-42-3", "jingbong/ENG-42-4"]);
	});

	it("recreates a writable follow-up on its recorded branch after worktree removal without losing commits", async () => {
		const fixture = createRepoFixture("repo-1", "alpha");
		const issue = makeIssue();

		const first = await gitService.createSessionCheckout({
			sessionKey: "wr-follow",
			issue,
			repositories: [fixture.config],
			mode: "writable",
		});
		if (first.checkout.mode !== "writable") {
			throw new Error("expected writable checkout");
		}
		const sessionBranch = first.checkout.repos["repo-1"]!.branch;

		// Make a commit inside the session worktree
		writeFileSync(join(first.workspace.path, "feature.txt"), "session work\n");
		git(first.workspace.path, ["add", "feature.txt"]);
		git(first.workspace.path, ["commit", "-m", "session commit"]);
		const sessionCommitSha = git(first.workspace.path, ["rev-parse", "HEAD"]);

		// Remove the worktree after the run; local branch must remain intact
		await gitService.removeSessionWorktree(first.workspace.path);
		expect(existsSync(first.workspace.path)).toBe(false);
		expect(
			git(fixture.localPath, ["rev-parse", `refs/heads/${sessionBranch}`]),
		).toBe(sessionCommitSha);

		// Advance origin/main while worktree is gone
		fixture.pushRemoteCommit("main", "other.txt", "unrelated\n");

		// Follow-up recreates the worktree on the recorded branch with the session commit intact
		const recreated = await gitService.createSessionCheckout({
			sessionKey: "wr-follow",
			issue,
			repositories: [fixture.config],
			mode: "writable",
			existing: first.checkout,
		});
		expect(recreated.checkout).toEqual(first.checkout);
		expect(git(recreated.workspace.path, ["branch", "--show-current"])).toBe(
			sessionBranch,
		);
		expect(git(recreated.workspace.path, ["rev-parse", "HEAD"])).toBe(
			sessionCommitSha,
		);
		expect(
			readFileSync(join(recreated.workspace.path, "feature.txt"), "utf8"),
		).toBe("session work\n");
	});

	it("supports writable checkout on an existing remote PR branch via branchOverrides", async () => {
		const fixture = createRepoFixture("repo-1", "alpha");
		const prSha = fixture.pushRemoteCommit(
			"alice/external-pr",
			"pr.txt",
			"from pr\n",
		);
		git(fixture.pusherPath, ["checkout", "main"]);

		const issue = makeIssue();
		const { workspace, checkout } = await gitService.createSessionCheckout({
			sessionKey: "pr-99",
			issue,
			repositories: [fixture.config],
			mode: "writable",
			branchOverrides: new Map([["repo-1", "alice/external-pr"]]),
		});

		expect(checkout).toEqual({
			mode: "writable",
			repos: {
				"repo-1": {
					baseBranch: "main",
					branch: "alice/external-pr",
					startCommit: prSha,
				},
			},
		});
		expect(git(workspace.path, ["branch", "--show-current"])).toBe(
			"alice/external-pr",
		);
		expect(git(workspace.path, ["rev-parse", "HEAD"])).toBe(prSha);
		expect(readFileSync(join(workspace.path, "pr.txt"), "utf8")).toBe(
			"from pr\n",
		);
	});

	it("handles multi-repo layouts, shared branch suffixing, and terminal-state deleteWorktree backstop", async () => {
		const repoA = createRepoFixture("repo-a", "alpha");
		const repoB = createRepoFixture("repo-b", "beta");
		const issue = makeIssue({ identifier: "ENG-77", branchName: "u/eng-77" });

		// Occupy jingbong/eng-77 in repoB only — both repos must step up to -2
		git(repoB.localPath, ["branch", "jingbong/eng-77"]);

		const { workspace, checkout } = await gitService.createSessionCheckout({
			sessionKey: "multi-1",
			issue,
			repositories: [repoA.config, repoB.config],
			mode: "writable",
		});

		expect(workspace.path).toBe(join(worktreesDir, "ENG-77", "multi-1"));
		expect(workspace.repoPaths).toEqual({
			"repo-a": join(worktreesDir, "ENG-77", "multi-1", "alpha"),
			"repo-b": join(worktreesDir, "ENG-77", "multi-1", "beta"),
		});
		expect(checkout.mode).toBe("writable");
		if (checkout.mode === "writable") {
			expect(checkout.repos["repo-a"]!.branch).toBe("jingbong/eng-77-2");
			expect(checkout.repos["repo-b"]!.branch).toBe("jingbong/eng-77-2");
		}

		// Also create a 1-repo read-only session under the same issue folder
		const ro = await gitService.createSessionCheckout({
			sessionKey: "single-ro",
			issue,
			repositories: [repoA.config],
			mode: "readonly",
		});
		expect(existsSync(ro.workspace.path)).toBe(true);

		// Terminal-state deleteWorktree("ENG-77") must find and prune all nested worktrees
		await gitService.deleteWorktree("ENG-77");
		expect(existsSync(join(worktreesDir, "ENG-77"))).toBe(false);

		// Neither repo should retain stale worktree entries under ENG-77
		expect(
			git(repoA.localPath, ["worktree", "list", "--porcelain"]),
		).not.toContain("ENG-77");
		expect(
			git(repoB.localPath, ["worktree", "list", "--porcelain"]),
		).not.toContain("ENG-77");
	});

	it("honors [repo=name#ref] baseBranchOverrides", async () => {
		const fixture = createRepoFixture("repo-1", "alpha");
		const releaseSha = fixture.pushRemoteCommit(
			"release/v2",
			"version.txt",
			"2.0.0\n",
		);
		git(fixture.pusherPath, ["checkout", "main"]);

		const { workspace, checkout } = await gitService.createSessionCheckout({
			sessionKey: "override-1",
			issue: makeIssue(),
			repositories: [fixture.config],
			mode: "readonly",
			baseBranchOverrides: new Map([["repo-1", "release/v2"]]),
		});

		expect(workspace.resolvedBaseBranches?.["repo-1"]).toEqual({
			branch: "release/v2",
			source: "commit-ish",
			detail: "[repo=...#release/v2]",
		});
		expect(checkout).toEqual({
			mode: "readonly",
			repos: { "repo-1": { baseBranch: "release/v2", commit: releaseSha } },
		});
		expect(readFileSync(join(workspace.path, "version.txt"), "utf8")).toBe(
			"2.0.0\n",
		);
	});

	it("fails without empty-directory fallback on invalid repos, bad refs, or partial multi-repo failure", async () => {
		const issue = makeIssue({ identifier: "ENG-99", branchName: "u/eng-99" });

		// 1. Non-git directory
		const notARepo = join(tmpRoot, "not-a-repo");
		mkdirSync(notARepo, { recursive: true });
		await expect(
			gitService.createSessionCheckout({
				sessionKey: "bad-repo",
				issue,
				repositories: [
					{
						id: "bad",
						name: "bad",
						repositoryPath: notARepo,
						workspaceBaseDir: worktreesDir,
						baseBranch: "main",
					},
				],
				mode: "readonly",
			}),
		).rejects.toThrow("is not a git repository");
		expect(existsSync(join(worktreesDir, "ENG-99", "bad-repo"))).toBe(false);

		// 2. Non-existent remote base branch
		const fixture = createRepoFixture("repo-1", "alpha");
		await expect(
			gitService.createSessionCheckout({
				sessionKey: "bad-ref",
				issue,
				repositories: [fixture.config],
				mode: "readonly",
				baseBranchOverrides: new Map([["repo-1", "does-not-exist"]]),
			}),
		).rejects.toThrow("git fetch origin does-not-exist failed");
		expect(existsSync(join(worktreesDir, "ENG-99", "bad-ref"))).toBe(false);

		// 3. Partial failure in N-repo writable checkout rolls back repo 1's worktree & new branch
		const repoB = createRepoFixture("repo-2", "beta");
		// Pre-create a conflicting file where repoB's worktree directory would go
		const partialRoot = join(worktreesDir, "ENG-99", "partial-1");
		mkdirSync(partialRoot, { recursive: true });
		writeFileSync(join(partialRoot, "beta"), "not a directory");

		await expect(
			gitService.createSessionCheckout({
				sessionKey: "partial-1",
				issue,
				repositories: [fixture.config, repoB.config],
				mode: "writable",
			}),
		).rejects.toThrow();

		// Repo 1's worktree and newly created branch must be rolled back
		expect(existsSync(join(partialRoot, "alpha"))).toBe(false);
		expect(
			git(fixture.localPath, ["branch", "--list", "jingbong/eng-99"]),
		).toBe("");

		// 4. Rejects unsafe sessionKey and mismatched follow-up mode
		await expect(
			gitService.createSessionCheckout({
				sessionKey: "../escape",
				issue,
				repositories: [fixture.config],
				mode: "readonly",
			}),
		).rejects.toThrow("Invalid sessionKey");

		await expect(
			gitService.createSessionCheckout({
				sessionKey: "mismatch",
				issue,
				repositories: [fixture.config],
				mode: "writable",
				existing: { mode: "readonly", repos: {} },
			}),
		).rejects.toThrow("Session checkout mode mismatch");
	});

	it("syncSessionBranchFromOrigin fast-forwards, preserves local-ahead commits, resets on force-push, and creates missing local branches", async () => {
		const fixture = createRepoFixture("repo-alpha", "alpha");
		const issue = makeIssue({
			identifier: "ENG-77",
			branchName: "louis/eng-77-pr",
		});

		// Create a writable session branch, push it to origin, then remove worktree
		const created = await gitService.createSessionCheckout({
			sessionKey: "sync1",
			issue,
			repositories: [fixture.config],
			mode: "writable",
		});
		const branch =
			created.checkout.mode === "writable"
				? created.checkout.repos["repo-alpha"]!.branch
				: "";
		git(created.workspace.path, ["push", "origin", branch]);
		await gitService.removeSessionWorktree(created.workspace.path);

		// 1. Remote moves ahead (human pushes a commit to the PR) -> fast-forwards local
		git(fixture.pusherPath, ["fetch", "origin", branch]);
		git(fixture.pusherPath, ["checkout", "-B", branch, "FETCH_HEAD"]);
		writeFileSync(join(fixture.pusherPath, "human.txt"), "human edit\n");
		git(fixture.pusherPath, ["add", "human.txt"]);
		git(fixture.pusherPath, ["commit", "-m", "human commit"]);
		git(fixture.pusherPath, ["push", "origin", branch]);
		const remoteTip1 = git(fixture.pusherPath, ["rev-parse", "HEAD"]);

		const ffResult = await gitService.syncSessionBranchFromOrigin(
			fixture.localPath,
			branch,
		);
		expect(ffResult).toEqual({
			commit: remoteTip1,
			updated: true,
			diverged: false,
		});
		expect(git(fixture.localPath, ["rev-parse", `refs/heads/${branch}`])).toBe(
			remoteTip1,
		);

		// 2. Local is ahead (unpushed commit) -> preserved without overwriting
		const recreated = await gitService.createSessionCheckout({
			sessionKey: "sync1",
			issue,
			repositories: [fixture.config],
			mode: "writable",
			existing: created.checkout,
		});
		writeFileSync(join(recreated.workspace.path, "local.txt"), "local\n");
		git(recreated.workspace.path, ["add", "local.txt"]);
		git(recreated.workspace.path, ["commit", "-m", "unpushed local"]);
		const localAhead = git(recreated.workspace.path, ["rev-parse", "HEAD"]);
		await gitService.removeSessionWorktree(recreated.workspace.path);

		const aheadResult = await gitService.syncSessionBranchFromOrigin(
			fixture.localPath,
			branch,
		);
		expect(aheadResult).toEqual({
			commit: localAhead,
			updated: false,
			diverged: false,
		});

		// 3. Remote force-pushed (diverged) -> syncs local ref to remote PR tip
		git(fixture.pusherPath, ["commit", "--amend", "-m", "rewritten PR commit"]);
		git(fixture.pusherPath, ["push", "--force", "origin", branch]);
		const forcePushedTip = git(fixture.pusherPath, ["rev-parse", "HEAD"]);

		const divergedResult = await gitService.syncSessionBranchFromOrigin(
			fixture.localPath,
			branch,
		);
		expect(divergedResult).toEqual({
			commit: forcePushedTip,
			updated: true,
			diverged: true,
		});
		expect(git(fixture.localPath, ["rev-parse", `refs/heads/${branch}`])).toBe(
			forcePushedTip,
		);

		// 4. Local branch missing -> created from remote tip
		git(fixture.localPath, ["branch", "-D", branch]);
		const recreatedBranch = await gitService.syncSessionBranchFromOrigin(
			fixture.localPath,
			branch,
		);
		expect(recreatedBranch).toEqual({
			commit: forcePushedTip,
			updated: true,
			diverged: false,
		});
		expect(git(fixture.localPath, ["rev-parse", `refs/heads/${branch}`])).toBe(
			forcePushedTip,
		);
	});
});

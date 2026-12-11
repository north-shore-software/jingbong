import { execFile, execSync, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve as pathResolve } from "node:path";

import type {
	BaseBranchResolution,
	Issue,
	ReadonlyRepoCheckout,
	RepoSetupHookEventHandler,
	RepositoryConfig,
	SessionCheckout,
	Workspace,
	WritableRepoCheckout,
} from "cyrus-core";
import { createLogger, getDefaultWorktreesDir, type ILogger } from "cyrus-core";
import { WorktreeIncludeService } from "./WorktreeIncludeService.js";

/**
 * Tracks writable branch names claimed in-process so concurrent
 * createSessionCheckout calls cannot pick the same branch name while git
 * commands are in flight. Entries are released only if worktree creation fails
 * and rolls back. Keyed by `<resolvedRepoPath>\0<branchName>`.
 */
const claimedSessionBranches = new Set<string>();

/**
 * Per-repository tail promise used to serialize `git fetch origin <ref>` +
 * `git rev-parse FETCH_HEAD` so concurrent checkouts on the same repo never
 * race on the shared `.git/FETCH_HEAD` file.
 */
const repoFetchQueues = new Map<string, Promise<unknown>>();

export interface CreateSessionCheckoutInput {
	/** Short, filesystem-safe, unique identifier per session */
	sessionKey: string;
	issue: Issue;
	repositories: RepositoryConfig[];
	mode: "readonly" | "writable";
	/** Per-repo base branch overrides from [repo=name#ref] syntax */
	baseBranchOverrides?: Map<string, string>;
	/**
	 * Optional existing remote branch per repo for new writable sessions that
	 * target an already-existing branch (e.g. an external GitHub PR's head branch)
	 * instead of minting a new `jingbong/<stem>` branch.
	 */
	branchOverrides?: Map<string, string>;
	/** Set when reusing or recreating a checkout for a follow-up prompt */
	existing?: SessionCheckout;
	/**
	 * Override workspace base directory. Required for 0-repo checkouts.
	 * For 1+ repos, defaults to the first repository's workspaceBaseDir.
	 */
	workspaceBaseDir?: string;
	globalSetupScript?: string;
	onRepoSetupHookEvent?: RepoSetupHookEventHandler;
	/**
	 * Optional env provider for remote git commands (`fetch`, `ls-remote`), e.g.
	 * to authenticate HTTPS remotes with a GitHub App installation token.
	 */
	getGitEnv?: (
		repo: RepositoryConfig,
	) => Promise<NodeJS.ProcessEnv | undefined>;
}

export interface CreateSessionCheckoutResult {
	workspace: Workspace;
	checkout: SessionCheckout;
}

export interface CreateGitWorktreeOptions {
	globalSetupScript?: string;
	/** Called for repository setup hook lifecycle events. Global setup hooks do not emit events. */
	onRepoSetupHookEvent?: RepoSetupHookEventHandler;
	/**
	 * Override workspace base directory. Required for 0-repo workspaces.
	 * For 1+ repos, defaults to the first repository's workspaceBaseDir.
	 */
	workspaceBaseDir?: string;
	/**
	 * Per-repo base branch overrides from [repo=name#branch] syntax.
	 * Takes highest priority over default base branches.
	 */
	baseBranchOverrides?: Map<string, string>;
}

export interface GitServiceOptions {
	cyrusHome?: string;
}

export interface DeleteWorktreeOptions {
	/**
	 * Repositories involved with this issue's workspace. When provided, each
	 * repo's `cyrus-teardown.sh` (if present) is invoked before worktree removal,
	 * with `cwd` set to that repo's worktree subdirectory.
	 *
	 * In the single-repo layout, the worktree subdirectory is the workspace root.
	 * In multi-repo layouts, it is `<workspace>/<repository.name>/`.
	 */
	repositories?: RepositoryConfig[];
}

/** Timeout for repo setup scripts (cyrus-setup.*). */
const SETUP_TIMEOUT_MS = 5 * 60 * 1000;

/** Timeout for repo teardown scripts (cyrus-teardown.*). */
const TEARDOWN_TIMEOUT_MS = 2 * 60 * 1000;

const HOOK_OUTPUT_TAIL_MAX_BYTES = 64 * 1024;
const HOOK_OUTPUT_TAIL_MAX_CHARS = 8_000;
const HOOK_OUTPUT_TAIL_MAX_LINES = 40;

type HookKind = "setup" | "teardown";

interface HookScriptOptions {
	scriptPath: string;
	hook: HookKind;
	/** Origin of the script for user-facing log messages. */
	originLabel: string;
	/** Working directory for the spawned process. */
	cwd: string;
	/** Environment variables to merge with `process.env`. */
	env: Record<string, string>;
	/** Timeout in milliseconds for the spawned process. */
	timeoutMs: number;
	repositoryName?: string;
	issueIdentifier?: string;
	onRepoSetupHookEvent?: RepoSetupHookEventHandler;
}

interface NodeExecError {
	signal?: string;
	message?: string;
	code?: number | string;
}

function isNodeExecError(value: unknown): value is NodeExecError {
	return typeof value === "object" && value !== null;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function redactHookOutput(
	output: string,
	opts: { cwd: string; env: Record<string, string> },
): string {
	let redacted = output;
	const pathValues = [opts.cwd, homedir(), process.cwd()]
		.flatMap((pathValue) =>
			pathValue.startsWith("/var/")
				? [`/private${pathValue}`, pathValue]
				: [pathValue],
		)
		.filter(Boolean);
	for (const pathValue of pathValues) {
		const isWorkspacePath =
			pathValue === opts.cwd || pathValue === `/private${opts.cwd}`;
		redacted = redacted.replace(
			new RegExp(escapeRegExp(pathValue), "g"),
			isWorkspacePath ? "[workspace]" : "[path]",
		);
	}
	redacted = redacted.replace(/\/private\[workspace\]/g, "[workspace]");

	redacted = redacted.replace(
		/(?:\/Users|\/home|\/var\/folders|\/private\/tmp|\/tmp)\/[^\s'"`<>)]*/g,
		"[path]",
	);

	redacted = redacted.replace(
		/\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASS|API[_-]?KEY|AUTH|CREDENTIAL|PRIVATE|ACCESS[_-]?KEY|REFRESH[_-]?TOKEN|SESSION|COOKIE)[A-Z0-9_]*)\s*=\s*([^\s]+)/gi,
		"$1=[REDACTED]",
	);

	const sensitiveEnvPattern =
		/(TOKEN|SECRET|PASSWORD|PASS|API[_-]?KEY|AUTH|CREDENTIAL|PRIVATE|ACCESS[_-]?KEY|REFRESH[_-]?TOKEN|SESSION|COOKIE)/i;
	const sensitiveValues = new Set<string>();
	for (const [key, value] of Object.entries({ ...process.env, ...opts.env })) {
		if (!sensitiveEnvPattern.test(key)) continue;
		if (!value || value.length < 4) continue;
		sensitiveValues.add(value);
	}
	for (const [key, value] of Object.entries(opts.env)) {
		if (key === "LINEAR_ISSUE_IDENTIFIER") continue;
		if (!value || value.length < 4) continue;
		sensitiveValues.add(value);
	}

	for (const value of sensitiveValues) {
		redacted = redacted.replace(
			new RegExp(escapeRegExp(value), "g"),
			"[REDACTED]",
		);
	}

	redacted = redacted
		.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
		.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]")
		.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]")
		.replace(/\bsk-[A-Za-z0-9_-]{20,}\b/g, "[REDACTED]")
		.replace(/\bxox[baprs]-[A-Za-z0-9-]{20,}\b/g, "[REDACTED]");

	return redacted;
}

function truncateHookOutputTail(output: string): {
	text: string;
	truncated: boolean;
} {
	const lines = output.split(/\r?\n/);
	let truncated = false;
	let selectedLines = lines;
	if (lines.length > HOOK_OUTPUT_TAIL_MAX_LINES) {
		truncated = true;
		selectedLines = lines.slice(-HOOK_OUTPUT_TAIL_MAX_LINES);
	}

	let tail = selectedLines.join("\n");
	if (tail.length > HOOK_OUTPUT_TAIL_MAX_CHARS) {
		truncated = true;
		tail = tail.slice(-HOOK_OUTPUT_TAIL_MAX_CHARS);
	}

	return { text: tail.trim(), truncated };
}

class HookOutputCollector {
	private chunks: string[] = [];
	private bytes = 0;

	append(chunk: Buffer | string): void {
		const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
		this.chunks.push(text);
		this.bytes += Buffer.byteLength(text, "utf8");

		while (this.bytes > HOOK_OUTPUT_TAIL_MAX_BYTES && this.chunks.length > 1) {
			const removed = this.chunks.shift() ?? "";
			this.bytes -= Buffer.byteLength(removed, "utf8");
		}

		if (this.bytes > HOOK_OUTPUT_TAIL_MAX_BYTES && this.chunks.length === 1) {
			const current = this.chunks[0] ?? "";
			const sliced = current.slice(-HOOK_OUTPUT_TAIL_MAX_BYTES);
			this.chunks[0] = sliced;
			this.bytes = Buffer.byteLength(sliced, "utf8");
		}
	}

	tail(opts: { cwd: string; env: Record<string, string> }): {
		text: string;
		truncated: boolean;
	} {
		return truncateHookOutputTail(redactHookOutput(this.chunks.join(""), opts));
	}
}

/**
 * Service responsible for Git worktree operations
 */
export class GitService {
	private logger: ILogger;
	private worktreeIncludeService: WorktreeIncludeService;
	private cyrusHome: string;

	constructor(options?: GitServiceOptions, logger?: ILogger) {
		this.logger = logger ?? createLogger({ component: "GitService" });
		this.worktreeIncludeService = new WorktreeIncludeService(this.logger);
		this.cyrusHome = options?.cyrusHome ?? join(homedir(), ".cyrus");
	}

	/**
	 * Check if a branch exists locally or remotely
	 */
	async branchExists(branchName: string, repoPath: string): Promise<boolean> {
		try {
			// Check if branch exists locally
			execSync(`git rev-parse --verify "${branchName}"`, {
				cwd: repoPath,
				stdio: "pipe",
			});
			return true;
		} catch {
			// Branch doesn't exist locally, check remote
			try {
				const remoteOutput = execSync(
					`git ls-remote --heads origin "${branchName}"`,
					{
						cwd: repoPath,
						stdio: "pipe",
					},
				);
				// Check if output is non-empty (branch actually exists on remote)
				return remoteOutput && remoteOutput.toString().trim().length > 0;
			} catch {
				return false;
			}
		}
	}

	/**
	 * Sanitize branch name by removing characters invalid in git refs.
	 * Git branch names cannot contain: space, ~, ^, :, ?, *, [, \, backtick,
	 * consecutive dots (..), ASCII control chars, or start/end with dot or slash.
	 * See `git check-ref-format` for the full specification.
	 */
	public sanitizeBranchName(name: string): string {
		if (!name) return name;
		return name
			.replace(/[`~^:?*[\]\\@{}\s]/g, "-") // replace invalid chars with dash
			.replace(/\.{2,}/g, ".") // collapse consecutive dots
			.replace(/\/{2,}/g, "/") // collapse consecutive slashes
			.replace(/\.lock(\/|$)/g, "$1") // remove .lock component
			.replace(/^[.\-/]+/, "") // strip leading dots, dashes, slashes
			.replace(/[.\-/]+$/, "") // strip trailing dots, dashes, slashes
			.replace(/-{2,}/g, "-"); // collapse consecutive dashes
	}

	/**
	 * Resolve mutable Git metadata directories for a repository/worktree.
	 * This includes linked worktree metadata paths (for example
	 * `.git/worktrees/<name>/FETCH_HEAD`) that must be writable by sandboxes.
	 */
	public getGitMetadataDirectories(workingDirectory: string): string[] {
		const resolvedDirectories = new Set<string>();
		const revParse = (
			flag: "--git-dir" | "--git-common-dir",
		): string | null => {
			try {
				const output = execSync(`git rev-parse ${flag}`, {
					cwd: workingDirectory,
					encoding: "utf8",
					stdio: "pipe",
				}).trim();
				return output ? pathResolve(workingDirectory, output) : null;
			} catch {
				return null;
			}
		};

		const gitDir = revParse("--git-dir");
		if (gitDir) {
			resolvedDirectories.add(gitDir);
		}

		const gitCommonDir = revParse("--git-common-dir");
		if (gitCommonDir) {
			resolvedDirectories.add(gitCommonDir);
		}

		return [...resolvedDirectories];
	}

	/**
	 * Resolve mutable Git metadata directories for an entire workspace,
	 * including every repository in a multi-repo session.
	 *
	 * For single-repo workspaces `workspace.path` is itself the worktree, so
	 * resolving from it is sufficient. For multi-repo workspaces, however,
	 * `workspace.path` is a plain parent container (not a git repo) and each
	 * repository lives in a sub-worktree under `workspace.repoPaths`. Each of
	 * those sub-worktrees has its own linked git metadata (for example
	 * `<mainRepo>/.git/worktrees/<name>/`) that must be writable by sandboxes —
	 * resolving only from the container would miss them entirely, breaking
	 * `git add`/`git merge`/etc. with "Operation not permitted".
	 */
	public getGitMetadataDirectoriesForWorkspace(workspace: Workspace): string[] {
		const candidateWorkingDirs = new Set<string>([
			workspace.path,
			...Object.values(workspace.repoPaths ?? {}),
		]);

		const resolvedDirectories = new Set<string>();
		for (const workingDir of candidateWorkingDirs) {
			for (const metadataDir of this.getGitMetadataDirectories(workingDir)) {
				resolvedDirectories.add(metadataDir);
			}
		}

		return [...resolvedDirectories];
	}

	/**
	 * Find an existing worktree by its checked-out branch name.
	 * Parses `git worktree list --porcelain` output and returns the worktree path
	 * if a worktree is found with the given branch checked out, or null otherwise.
	 */
	findWorktreeByBranch(branchName: string, repoPath: string): string | null {
		try {
			const output = execSync("git worktree list --porcelain", {
				cwd: repoPath,
				encoding: "utf-8",
			});

			const blocks = output.split("\n\n");
			for (const block of blocks) {
				const lines = block.split("\n");
				let worktreePath: string | null = null;
				let branchRef: string | null = null;

				for (const line of lines) {
					if (line.startsWith("worktree ")) {
						worktreePath = line.slice("worktree ".length);
					} else if (line.startsWith("branch ")) {
						branchRef = line.slice("branch refs/heads/".length);
					}
				}

				if (worktreePath && branchRef === branchName) {
					return worktreePath;
				}
			}

			return null;
		} catch {
			return null;
		}
	}

	/**
	 * Build the writable branch stem for an issue: Linear's suggested branch name
	 * with its user prefix swapped for "jingbong/" (falling back to the issue
	 * identifier).
	 */
	public buildSessionBranchStem(
		branchName: string | null | undefined,
		identifier: string,
	): string {
		const linearName = String(branchName || "")
			.split("/")
			.pop()!
			.replace(/[^A-Za-z0-9._-]+/g, "-")
			.replace(/^-+|-+$/g, "");
		const stem = this.sanitizeBranchName(linearName || identifier);
		return `jingbong/${stem || this.sanitizeBranchName(identifier)}`;
	}

	/**
	 * Run a git command asynchronously with explicit argv (no shell interpolation).
	 */
	private runGit(
		cwd: string,
		args: string[],
		timeoutMs = 120_000,
		env?: NodeJS.ProcessEnv,
	): Promise<string> {
		return new Promise((resolve, reject) => {
			execFile(
				"git",
				args,
				{
					cwd,
					encoding: "utf8",
					maxBuffer: 64 * 1024 * 1024,
					timeout: timeoutMs,
					...(env ? { env } : {}),
				},
				(error, stdout, stderr) => {
					if (error) {
						const detail = stderr?.trim() || error.message;
						reject(new Error(`git ${args.join(" ")} failed: ${detail}`));
						return;
					}
					resolve(stdout.trim());
				},
			);
		});
	}

	/**
	 * Fetch a ref from `origin` and resolve its commit SHA while serializing
	 * per-repository access to `.git/FETCH_HEAD` across concurrent checkouts.
	 */
	private fetchCommitFromOrigin(
		repoPath: string,
		ref: string,
		env?: NodeJS.ProcessEnv,
	): Promise<string> {
		const key = pathResolve(repoPath);
		const prev = repoFetchQueues.get(key) ?? Promise.resolve();
		const next = prev
			.catch(() => undefined)
			.then(async () => {
				await this.runGit(repoPath, ["fetch", "origin", ref], 120_000, env);
				return this.runGit(repoPath, ["rev-parse", "FETCH_HEAD"]);
			});
		const tail = next.then(
			() => undefined,
			() => undefined,
		);
		repoFetchQueues.set(key, tail);
		tail.finally(() => {
			if (repoFetchQueues.get(key) === tail) {
				repoFetchQueues.delete(key);
			}
		});
		return next;
	}

	/**
	 * Check whether a branch name already exists locally or on `origin`.
	 */
	private async isBranchTaken(
		branchName: string,
		repoPath: string,
		env?: NodeJS.ProcessEnv,
	): Promise<boolean> {
		try {
			await this.runGit(repoPath, [
				"show-ref",
				"--verify",
				"--quiet",
				`refs/heads/${branchName}`,
			]);
			return true;
		} catch {
			// Not present locally; check remote
		}

		const remoteOutput = await this.runGit(
			repoPath,
			["ls-remote", "--heads", "origin", `refs/heads/${branchName}`],
			60_000,
			env,
		);
		return remoteOutput.length > 0;
	}

	/**
	 * Pick a writable branch name (`jingbong/<stem>`, or `-2`, `-3`, …) that is
	 * unused locally, on `origin`, and across branches claimed in this process,
	 * and reserve it in `claimedSessionBranches`.
	 */
	private async reserveUniqueSessionBranch(
		issue: Issue,
		repositories: RepositoryConfig[],
		getGitEnv?: (
			repo: RepositoryConfig,
		) => Promise<NodeJS.ProcessEnv | undefined>,
	): Promise<{ branch: string; release: () => void }> {
		const stem = this.buildSessionBranchStem(
			issue.branchName,
			issue.identifier,
		);
		const repoKeys = repositories.map((repo) =>
			pathResolve(repo.repositoryPath),
		);

		for (let n = 1; ; n++) {
			const candidate = n === 1 ? stem : `${stem}-${n}`;
			const keys = repoKeys.map((rk) => `${rk}\0${candidate}`);
			if (keys.some((key) => claimedSessionBranches.has(key))) {
				continue;
			}

			let taken = false;
			for (const repo of repositories) {
				const env = getGitEnv ? await getGitEnv(repo) : undefined;
				if (await this.isBranchTaken(candidate, repo.repositoryPath, env)) {
					taken = true;
					break;
				}
			}
			if (taken) {
				continue;
			}

			// Re-check synchronously after awaits so concurrent callers cannot claim
			// the same candidate before git creates the local ref.
			if (keys.some((key) => claimedSessionBranches.has(key))) {
				continue;
			}

			for (const key of keys) {
				claimedSessionBranches.add(key);
			}
			return {
				branch: candidate,
				release: () => {
					for (const key of keys) {
						claimedSessionBranches.delete(key);
					}
				},
			};
		}
	}

	/**
	 * Determine the base branch for an issue with full resolution info.
	 *
	 * Priority order:
	 * 0. Explicit override from [repo=name#branch] syntax
	 * 1. Repository default base branch
	 *
	 * @param baseBranchOverride Optional override from [repo=name#branch] syntax (highest priority)
	 */
	async determineBaseBranch(
		issue: Issue,
		repository: RepositoryConfig,
		baseBranchOverride?: string,
	): Promise<BaseBranchResolution> {
		if (baseBranchOverride) {
			this.logger.info(
				`Using commit-ish override '${baseBranchOverride}' as base branch for ${issue.identifier} in repo ${repository.name}`,
			);
			return {
				branch: baseBranchOverride,
				source: "commit-ish",
				detail: `[repo=...#${baseBranchOverride}]`,
			};
		}

		return {
			branch: repository.baseBranch,
			source: "default",
		};
	}

	/**
	 * Create or recreate a session-scoped checkout under
	 * `<worktreesDir>/<ISSUE-ID>/<sessionKey>/` (1 repo) or
	 * `<worktreesDir>/<ISSUE-ID>/<sessionKey>/<repoName>/` (N repos).
	 *
	 * - New read-only session: fetches `<base>` from `origin`, records `FETCH_HEAD`,
	 *   checks out detached HEAD at that commit, and skips setup scripts.
	 * - New writable session: fetches `<base>` from `origin`, picks a unique branch
	 *   name (`jingbong/<stem>`, `-2`, `-3`, …), checks out `-b <branch> <commit>`,
	 *   copies `.worktreeinclude` files, and runs setup scripts.
	 * - Follow-up (`existing` set): reuses worktrees still on disk or recreates
	 *   missing worktrees from the recorded commit (readonly) / branch (writable),
	 *   never fetching or moving the base.
	 * - Never falls back to an empty directory on error.
	 */
	async createSessionCheckout(
		input: CreateSessionCheckoutInput,
	): Promise<CreateSessionCheckoutResult> {
		const {
			sessionKey,
			issue,
			repositories,
			mode,
			baseBranchOverrides,
			branchOverrides,
			existing,
			workspaceBaseDir: overrideBaseDir,
			globalSetupScript,
			onRepoSetupHookEvent,
			getGitEnv,
		} = input;

		if (
			!sessionKey ||
			sessionKey === "." ||
			sessionKey === ".." ||
			!/^[A-Za-z0-9._-]+$/.test(sessionKey)
		) {
			throw new Error(`Invalid sessionKey: "${sessionKey}"`);
		}

		if (existing && existing.mode !== mode) {
			throw new Error(
				`Session checkout mode mismatch: existing is "${existing.mode}", requested "${mode}"`,
			);
		}

		if (repositories.length === 0) {
			const baseDir = overrideBaseDir;
			if (!baseDir) {
				throw new Error(
					"workspaceBaseDir is required when no repositories are provided",
				);
			}
			const workspacePath = join(baseDir, issue.identifier, sessionKey);
			mkdirSync(workspacePath, { recursive: true });
			if (mode === "writable" && globalSetupScript) {
				await this.runSetupScript(
					globalSetupScript,
					"global",
					workspacePath,
					issue,
				);
			}
			const checkout: SessionCheckout =
				existing ??
				(mode === "readonly"
					? { mode: "readonly", repos: {} }
					: { mode: "writable", repos: {} });
			return {
				workspace: {
					path: workspacePath,
					isGitWorktree: false,
				},
				checkout,
			};
		}

		const baseDir = overrideBaseDir ?? repositories[0]!.workspaceBaseDir;
		const sessionRootPath = join(baseDir, issue.identifier, sessionKey);
		const isMultiRepo = repositories.length > 1;
		const getTargetPath = (repo: RepositoryConfig) =>
			isMultiRepo ? join(sessionRootPath, repo.name) : sessionRootPath;

		// Verify every repository path is a git repository up front
		for (const repo of repositories) {
			try {
				await this.runGit(repo.repositoryPath, ["rev-parse", "--git-dir"]);
			} catch {
				throw new Error(`${repo.repositoryPath} is not a git repository`);
			}
		}

		const createdWorktrees: Array<{
			repoPath: string;
			wtPath: string;
			createdBranch?: string;
		}> = [];

		const rollbackCreatedWorktrees = async () => {
			for (const entry of createdWorktrees.reverse()) {
				try {
					await this.runGit(
						entry.repoPath,
						["worktree", "remove", "--force", entry.wtPath],
						30_000,
					);
				} catch {
					try {
						rmSync(entry.wtPath, { recursive: true, force: true });
					} catch {
						// Best-effort cleanup
					}
				}
				try {
					await this.runGit(entry.repoPath, ["worktree", "prune"], 10_000);
				} catch {
					// Best-effort cleanup
				}
				if (entry.createdBranch) {
					try {
						await this.runGit(
							entry.repoPath,
							["branch", "-D", entry.createdBranch],
							10_000,
						);
					} catch {
						// Best-effort cleanup
					}
				}
			}
		};

		// Follow-up: reuse or recreate from recorded checkout without fetching
		if (existing) {
			for (const repo of repositories) {
				if (!existing.repos[repo.id]) {
					throw new Error(
						`Existing session checkout is missing repository "${repo.id}" (${repo.name})`,
					);
				}
			}

			const repoPaths: Record<string, string> = {};
			const resolvedBaseBranches: Record<string, BaseBranchResolution> = {};
			const recreatedRepos: Array<{ repo: RepositoryConfig; wtPath: string }> =
				[];

			try {
				if (isMultiRepo) {
					mkdirSync(sessionRootPath, { recursive: true });
				}

				for (const repo of repositories) {
					const wtPath = getTargetPath(repo);
					const record = existing.repos[repo.id]!;
					const override = baseBranchOverrides?.get(repo.id);
					resolvedBaseBranches[repo.id] =
						override && override === record.baseBranch
							? {
									branch: record.baseBranch,
									source: "commit-ish",
									detail: `[repo=...#${override}]`,
								}
							: record.baseBranch !== repo.baseBranch
								? {
										branch: record.baseBranch,
										source: "commit-ish",
										detail: `[repo=...#${record.baseBranch}]`,
									}
								: { branch: record.baseBranch, source: "default" };
					repoPaths[repo.id] = wtPath;

					if (this.isGitWorktree(wtPath)) {
						this.logger.info(
							`Reusing existing session worktree at ${wtPath} for ${repo.name}`,
						);
						continue;
					}

					// Prune stale worktree entries in case the directory was removed externally
					try {
						await this.runGit(
							repo.repositoryPath,
							["worktree", "prune"],
							10_000,
						);
					} catch {
						// Best-effort prune
					}

					mkdirSync(dirname(wtPath), { recursive: true });

					if (existing.mode === "readonly") {
						const roRecord = existing.repos[repo.id]!;
						this.logger.info(
							`Recreating read-only worktree at ${wtPath} at ${roRecord.commit}`,
						);
						await this.runGit(repo.repositoryPath, [
							"worktree",
							"add",
							"--detach",
							wtPath,
							roRecord.commit,
						]);
					} else {
						const rwRecord = existing.repos[repo.id]!;
						this.logger.info(
							`Recreating writable worktree at ${wtPath} on branch ${rwRecord.branch}`,
						);
						await this.runGit(repo.repositoryPath, [
							"worktree",
							"add",
							wtPath,
							rwRecord.branch,
						]);
					}

					createdWorktrees.push({ repoPath: repo.repositoryPath, wtPath });
					recreatedRepos.push({ repo, wtPath });
				}
			} catch (error) {
				await rollbackCreatedWorktrees();
				throw error;
			}

			if (existing.mode === "writable" && recreatedRepos.length > 0) {
				if (isMultiRepo && globalSetupScript) {
					await this.runSetupScript(
						globalSetupScript,
						"global",
						sessionRootPath,
						issue,
					);
				}
				for (const { repo, wtPath } of recreatedRepos) {
					await this.worktreeIncludeService.copyIgnoredFiles(
						repo.repositoryPath,
						wtPath,
					);
					if (!isMultiRepo && globalSetupScript) {
						await this.runSetupScript(
							globalSetupScript,
							"global",
							wtPath,
							issue,
						);
					}
					await this.runRepoSetupScript(
						wtPath,
						issue,
						repo.name,
						onRepoSetupHookEvent,
					);
				}
			}

			return {
				workspace: isMultiRepo
					? {
							path: sessionRootPath,
							isGitWorktree: true,
							repoPaths,
							resolvedBaseBranches,
						}
					: {
							path: sessionRootPath,
							isGitWorktree: true,
							resolvedBaseBranches,
						},
				checkout: existing,
			};
		}

		// New session: fetch base branch (or existing target branch for PR writable
		// checkouts) for every repo and resolve FETCH_HEAD
		const prepared: Array<{
			repo: RepositoryConfig;
			resolution: BaseBranchResolution;
			commit: string;
			wtPath: string;
			existingTargetBranch?: string;
		}> = [];

		for (const repo of repositories) {
			const resolution = await this.determineBaseBranch(
				issue,
				repo,
				baseBranchOverrides?.get(repo.id),
			);
			const existingTargetBranch =
				mode === "writable" ? branchOverrides?.get(repo.id) : undefined;
			const refToFetch = existingTargetBranch ?? resolution.branch;
			const gitEnv = getGitEnv ? await getGitEnv(repo) : undefined;
			const commit = await this.fetchCommitFromOrigin(
				repo.repositoryPath,
				refToFetch,
				gitEnv,
			);
			prepared.push({
				repo,
				resolution,
				commit,
				wtPath: getTargetPath(repo),
				existingTargetBranch,
			});
		}

		const reposNeedingNewBranch =
			mode === "writable"
				? prepared
						.filter((entry) => !entry.existingTargetBranch)
						.map((entry) => entry.repo)
				: [];
		const reservation =
			reposNeedingNewBranch.length > 0
				? await this.reserveUniqueSessionBranch(
						issue,
						reposNeedingNewBranch,
						getGitEnv,
					)
				: null;

		const repoPaths: Record<string, string> = {};
		const resolvedBaseBranches: Record<string, BaseBranchResolution> = {};
		const readonlyRepos: Record<string, ReadonlyRepoCheckout> = {};
		const writableRepos: Record<string, WritableRepoCheckout> = {};

		try {
			if (isMultiRepo) {
				mkdirSync(sessionRootPath, { recursive: true });
			}

			for (const {
				repo,
				resolution,
				commit,
				wtPath,
				existingTargetBranch,
			} of prepared) {
				mkdirSync(dirname(wtPath), { recursive: true });

				if (mode === "readonly") {
					this.logger.info(
						`Creating read-only session worktree at ${wtPath} at ${commit}`,
					);
					await this.runGit(repo.repositoryPath, [
						"worktree",
						"add",
						"--detach",
						wtPath,
						commit,
					]);
					createdWorktrees.push({ repoPath: repo.repositoryPath, wtPath });
					readonlyRepos[repo.id] = {
						baseBranch: resolution.branch,
						commit,
					};
				} else if (existingTargetBranch) {
					this.logger.info(
						`Creating writable session worktree at ${wtPath} on existing branch ${existingTargetBranch} at ${commit}`,
					);
					await this.runGit(repo.repositoryPath, [
						"worktree",
						"add",
						"-B",
						existingTargetBranch,
						wtPath,
						commit,
					]);
					createdWorktrees.push({ repoPath: repo.repositoryPath, wtPath });
					writableRepos[repo.id] = {
						baseBranch: resolution.branch,
						branch: existingTargetBranch,
						startCommit: commit,
					};
				} else {
					const branch = reservation!.branch;
					this.logger.info(
						`Creating writable session worktree at ${wtPath} on new branch ${branch} from ${commit}`,
					);
					await this.runGit(repo.repositoryPath, [
						"worktree",
						"add",
						"-b",
						branch,
						wtPath,
						commit,
					]);
					createdWorktrees.push({
						repoPath: repo.repositoryPath,
						wtPath,
						createdBranch: branch,
					});
					writableRepos[repo.id] = {
						baseBranch: resolution.branch,
						branch,
						startCommit: commit,
					};
				}

				repoPaths[repo.id] = wtPath;
				resolvedBaseBranches[repo.id] = resolution;
			}
		} catch (error) {
			await rollbackCreatedWorktrees();
			reservation?.release();
			throw error;
		}

		if (mode === "writable") {
			if (isMultiRepo && globalSetupScript) {
				await this.runSetupScript(
					globalSetupScript,
					"global",
					sessionRootPath,
					issue,
				);
			}
			for (const { repo, wtPath } of prepared) {
				await this.worktreeIncludeService.copyIgnoredFiles(
					repo.repositoryPath,
					wtPath,
				);
				if (!isMultiRepo && globalSetupScript) {
					await this.runSetupScript(globalSetupScript, "global", wtPath, issue);
				}
				await this.runRepoSetupScript(
					wtPath,
					issue,
					repo.name,
					onRepoSetupHookEvent,
				);
			}
		}

		const checkout: SessionCheckout =
			mode === "readonly"
				? { mode: "readonly", repos: readonlyRepos }
				: { mode: "writable", repos: writableRepos };

		return {
			workspace: isMultiRepo
				? {
						path: sessionRootPath,
						isGitWorktree: true,
						repoPaths,
						resolvedBaseBranches,
					}
				: {
						path: sessionRootPath,
						isGitWorktree: true,
						resolvedBaseBranches,
					},
			checkout,
		};
	}

	/**
	 * Remove a session's worktree(s) and directory without deleting any branches.
	 * Used after a session run finishes; the next follow-up recreates the worktree
	 * from `SessionCheckout`.
	 */
	async removeSessionWorktree(workspacePath: string): Promise<void> {
		if (!existsSync(workspacePath)) {
			return;
		}

		const worktreePaths = this.findWorktreesUnderPath(workspacePath);
		const parentRepoPaths = new Set<string>();

		for (const wtPath of worktreePaths) {
			try {
				const mainRepoPath = this.getMainRepoFromWorktree(wtPath);
				if (mainRepoPath) {
					parentRepoPaths.add(mainRepoPath);
				}
				const cwd = mainRepoPath ?? wtPath;
				await this.runGit(
					cwd,
					["worktree", "remove", "--force", wtPath],
					30_000,
				);
			} catch (error) {
				this.logger.warn(
					`Failed to remove session worktree at ${wtPath}: ${(error as Error).message}`,
				);
			}
		}

		try {
			rmSync(workspacePath, { recursive: true, force: true });
		} catch (error) {
			this.logger.warn(
				`Failed to remove session workspace directory ${workspacePath}: ${(error as Error).message}`,
			);
		}

		for (const repoPath of parentRepoPaths) {
			try {
				await this.runGit(repoPath, ["worktree", "prune"], 10_000);
			} catch {
				// Best-effort prune
			}
		}
	}

	/**
	 * Create a workspace for an issue with 0, 1, or N repositories.
	 *
	 * - **0 repos**: Creates a plain folder at `workspaceBaseDir/ISSUE-ID/` (no git worktree)
	 * - **1 repo**: Git worktree directly at `repo.workspaceBaseDir/ISSUE-ID/` (preserves current behavior)
	 * - **N repos**: Parent folder at `workspaceBaseDir/ISSUE-ID/` with per-repo worktree subdirs
	 */
	async createGitWorktree(
		issue: Issue,
		repositories: RepositoryConfig[],
		options?: CreateGitWorktreeOptions,
	): Promise<Workspace> {
		const {
			globalSetupScript,
			onRepoSetupHookEvent,
			workspaceBaseDir: overrideBaseDir,
			baseBranchOverrides,
		} = options ?? {};

		if (repositories.length === 0) {
			// 0 repos: create a plain folder (no git worktree)
			const baseDir = overrideBaseDir;
			if (!baseDir) {
				throw new Error(
					"workspaceBaseDir is required in options when no repositories are provided",
				);
			}
			const workspacePath = join(baseDir, issue.identifier);
			mkdirSync(workspacePath, { recursive: true });
			this.logger.info(
				`Created plain workspace (no repos) at ${workspacePath}`,
			);

			// Run global setup script if configured
			if (globalSetupScript) {
				await this.runSetupScript(
					globalSetupScript,
					"global",
					workspacePath,
					issue,
				);
			}

			return {
				path: workspacePath,
				isGitWorktree: false,
			};
		}

		if (repositories.length === 1) {
			// 1 repo: preserve exact current behavior
			const repoId = repositories[0]!.id;
			const overrideValue = baseBranchOverrides?.get(repoId);
			this.logger.info(
				`createGitWorktree: baseBranchOverrides=${baseBranchOverrides ? `Map(size=${baseBranchOverrides.size})` : "undefined"}, repoId=${repoId}, overrideValue=${overrideValue ?? "undefined"}`,
			);
			return this.createSingleRepoWorktree(
				issue,
				repositories[0]!,
				globalSetupScript,
				undefined,
				overrideValue,
				onRepoSetupHookEvent,
			);
		}

		// N repos: parent folder with per-repo subdirectories
		const baseDir = overrideBaseDir ?? repositories[0]!.workspaceBaseDir;
		const parentPath = join(baseDir, issue.identifier);
		mkdirSync(parentPath, { recursive: true });
		this.logger.info(
			`Creating multi-repo workspace at ${parentPath} for ${repositories.length} repositories`,
		);

		// Run global setup script once in the parent directory
		if (globalSetupScript) {
			await this.runSetupScript(globalSetupScript, "global", parentPath, issue);
		}

		const repoPaths: Record<string, string> = {};
		const resolvedBaseBranches: Record<string, BaseBranchResolution> = {};

		for (const repository of repositories) {
			const repoSubPath = join(parentPath, repository.name);
			this.logger.info(
				`Creating worktree for repo '${repository.name}' at ${repoSubPath}`,
			);

			try {
				const repoWorkspace = await this.createSingleRepoWorktree(
					issue,
					repository,
					undefined, // global setup already ran
					repoSubPath, // override workspace path for N-repo layout
					baseBranchOverrides?.get(repository.id),
					onRepoSetupHookEvent,
				);
				repoPaths[repository.id] = repoWorkspace.path;
				if (repoWorkspace.resolvedBaseBranches) {
					Object.assign(
						resolvedBaseBranches,
						repoWorkspace.resolvedBaseBranches,
					);
				}
			} catch (error) {
				this.logger.error(
					`Failed to create worktree for repo '${repository.name}': ${(error as Error).message}`,
				);
				// Create fallback directory for this repo
				mkdirSync(repoSubPath, { recursive: true });
				repoPaths[repository.id] = repoSubPath;
			}
		}

		return {
			path: parentPath,
			isGitWorktree: true,
			repoPaths,
			resolvedBaseBranches,
		};
	}

	/**
	 * Create a single git worktree for one repository.
	 * This is the core worktree creation logic, used by createGitWorktree for both
	 * single-repo and multi-repo cases.
	 *
	 * @param workspacePathOverride - Override the workspace path (used for N-repo subdirectories)
	 */
	private async createSingleRepoWorktree(
		issue: Issue,
		repository: RepositoryConfig,
		globalSetupScript?: string,
		workspacePathOverride?: string,
		baseBranchOverride?: string,
		onRepoSetupHookEvent?: RepoSetupHookEventHandler,
	): Promise<Workspace> {
		this.logger.info(
			`createSingleRepoWorktree for ${repository.name} (id=${repository.id}): baseBranchOverride=${baseBranchOverride ?? "undefined"}`,
		);
		// Build a fallback resolution for error paths where determineBaseBranch hasn't run
		const fallbackResolution: BaseBranchResolution = baseBranchOverride
			? {
					branch: baseBranchOverride,
					source: "commit-ish",
					detail: `[repo=...#${baseBranchOverride}]`,
				}
			: { branch: repository.baseBranch, source: "default" };

		try {
			// Verify this is a git repository
			try {
				execSync("git rev-parse --git-dir", {
					cwd: repository.repositoryPath,
					stdio: "pipe",
				});
			} catch (_e) {
				this.logger.error(
					`${repository.repositoryPath} is not a git repository`,
				);
				throw new Error("Not a git repository");
			}

			// Use Linear's preferred branch name, or generate one if not available
			const rawBranchName =
				issue.branchName ||
				`${issue.identifier}-${issue.title
					?.toLowerCase()
					.replace(/\s+/g, "-")
					.substring(0, 30)}`;
			const branchName = this.sanitizeBranchName(rawBranchName);
			const workspacePath =
				workspacePathOverride ??
				join(repository.workspaceBaseDir, issue.identifier);

			// Ensure workspace directory's parent exists
			mkdirSync(
				workspacePathOverride
					? join(workspacePath, "..")
					: repository.workspaceBaseDir,
				{ recursive: true },
			);

			// Determine base branch early (commit-ish > graphite > parent > default)
			// This runs before worktree existence checks so all return paths have the resolution
			const resolution = await this.determineBaseBranch(
				issue,
				repository,
				baseBranchOverride,
			);
			const baseBranch = resolution.branch;

			// Check if worktree already exists
			try {
				const worktrees = execSync("git worktree list --porcelain", {
					cwd: repository.repositoryPath,
					encoding: "utf-8",
				});

				// Use exact line match to avoid substring false positives
				// (e.g., "/path/CYSV-56" matching "/path/CYSV-56/cyrus")
				const worktreeLines = worktrees
					.split("\n")
					.filter((line) => line.startsWith("worktree "))
					.map((line) => line.substring("worktree ".length));

				if (worktreeLines.includes(workspacePath)) {
					// Verify the worktree is actually valid on disk (not a stale entry
					// from a previous cleanup that deleted the directory)
					if (this.isGitWorktree(workspacePath)) {
						this.logger.info(
							`Worktree already exists at ${workspacePath}, using existing`,
						);
						return {
							path: workspacePath,
							isGitWorktree: true,
							resolvedBaseBranches: { [repository.id]: resolution },
						};
					}
					// Stale worktree entry — prune and continue with creation
					this.logger.info(
						`Stale worktree entry found for ${workspacePath}, pruning and recreating`,
					);
					try {
						execSync("git worktree prune", {
							cwd: repository.repositoryPath,
							stdio: "pipe",
						});
					} catch {
						// Prune failed, continue anyway
					}
				}
			} catch (_e) {
				// git worktree command failed, continue with creation
			}

			// Check if branch already exists
			let createBranch = true;
			try {
				execSync(`git rev-parse --verify "${branchName}"`, {
					cwd: repository.repositoryPath,
					stdio: "pipe",
				});
				createBranch = false;
			} catch (_e) {
				// Branch doesn't exist, we'll create it
			}

			// If the branch already exists, check if it's already checked out in another worktree
			if (!createBranch) {
				const existingWorktreePath = this.findWorktreeByBranch(
					branchName,
					repository.repositoryPath,
				);
				if (existingWorktreePath && existingWorktreePath !== workspacePath) {
					this.logger.info(
						`Branch "${branchName}" is already checked out in worktree at ${existingWorktreePath}, reusing existing worktree`,
					);
					return {
						path: existingWorktreePath,
						isGitWorktree: true,
						resolvedBaseBranches: { [repository.id]: resolution },
					};
				}
			}

			// Fetch latest changes from remote
			this.logger.debug("Fetching latest changes from remote...");
			let hasRemote = true;
			try {
				execSync("git fetch origin", {
					cwd: repository.repositoryPath,
					stdio: "pipe",
				});
			} catch (e) {
				this.logger.warn(
					"Warning: git fetch failed, proceeding with local branch:",
					(e as Error).message,
				);
				hasRemote = false;
			}

			// Create the worktree - use determined base branch
			let worktreeCmd: string;
			if (createBranch) {
				if (hasRemote) {
					// Check if the base branch exists remotely
					let useRemoteBranch = false;
					try {
						const remoteOutput = execSync(
							`git ls-remote --heads origin "${baseBranch}"`,
							{
								cwd: repository.repositoryPath,
								stdio: "pipe",
							},
						);
						// Check if output is non-empty (branch actually exists on remote)
						useRemoteBranch =
							remoteOutput && remoteOutput.toString().trim().length > 0;
						if (!useRemoteBranch) {
							this.logger.info(
								`Base branch '${baseBranch}' not found on remote, checking locally...`,
							);
						}
					} catch {
						// Base branch doesn't exist remotely, use local or fall back to default
						this.logger.info(
							`Base branch '${baseBranch}' not found on remote, checking locally...`,
						);
					}

					if (useRemoteBranch) {
						// Use remote version of base branch with --track to set upstream
						const remoteBranch = `origin/${baseBranch}`;
						this.logger.info(
							`Creating git worktree at ${workspacePath} from ${remoteBranch} (tracking ${baseBranch})`,
						);
						worktreeCmd = `git worktree add --track -b "${branchName}" "${workspacePath}" "${remoteBranch}"`;
					} else {
						// Check if base branch exists locally
						try {
							execSync(`git rev-parse --verify "${baseBranch}"`, {
								cwd: repository.repositoryPath,
								stdio: "pipe",
							});
							// Use local base branch (can't track since remote doesn't have it)
							this.logger.info(
								`Creating git worktree at ${workspacePath} from local ${baseBranch}`,
							);
							worktreeCmd = `git worktree add -b "${branchName}" "${workspacePath}" "${baseBranch}"`;
						} catch {
							// Base branch doesn't exist locally either, fall back to remote default with --track
							this.logger.info(
								`Base branch '${baseBranch}' not found locally, falling back to remote ${repository.baseBranch} (tracking ${repository.baseBranch})`,
							);
							const defaultRemoteBranch = `origin/${repository.baseBranch}`;
							worktreeCmd = `git worktree add --track -b "${branchName}" "${workspacePath}" "${defaultRemoteBranch}"`;
						}
					}
				} else {
					// No remote, use local branch (no tracking since no remote)
					this.logger.info(
						`Creating git worktree at ${workspacePath} from local ${baseBranch}`,
					);
					worktreeCmd = `git worktree add -b "${branchName}" "${workspacePath}" "${baseBranch}"`;
				}
			} else {
				// Branch already exists, just check it out
				this.logger.info(
					`Creating git worktree at ${workspacePath} with existing branch ${branchName}`,
				);
				worktreeCmd = `git worktree add "${workspacePath}" "${branchName}"`;
			}

			execSync(worktreeCmd, {
				cwd: repository.repositoryPath,
				stdio: "pipe",
			});

			// Copy files specified in .worktreeinclude that are also in .gitignore
			// This runs before setup scripts so they can access these files
			await this.worktreeIncludeService.copyIgnoredFiles(
				repository.repositoryPath,
				workspacePath,
			);

			// First, run the global setup script if configured
			if (globalSetupScript) {
				await this.runSetupScript(
					globalSetupScript,
					"global",
					workspacePath,
					issue,
				);
			}

			// Then, check for repository setup scripts (cross-platform)
			await this.runRepoSetupScript(
				workspacePath,
				issue,
				repository.name,
				onRepoSetupHookEvent,
			);

			return {
				path: workspacePath,
				isGitWorktree: true,
				resolvedBaseBranches: { [repository.id]: resolution },
			};
		} catch (error) {
			const errorMessage = (error as Error).message;
			this.logger.error("Failed to create git worktree:", errorMessage);

			// Check if the error is "branch already checked out in another worktree"
			// Git error format: "fatal: 'branch-name' is already used by worktree at '/path/to/worktree'"
			const worktreeMatch = errorMessage.match(
				/already used by worktree at '([^']+)'/,
			);
			if (worktreeMatch?.[1] && existsSync(worktreeMatch[1])) {
				this.logger.info(
					`Reusing existing worktree at ${worktreeMatch[1]} (branch already checked out)`,
				);
				return {
					path: worktreeMatch[1],
					isGitWorktree: true,
					resolvedBaseBranches: { [repository.id]: fallbackResolution },
				};
			}

			// Fall back to regular directory if git worktree fails
			const fallbackPath =
				workspacePathOverride ??
				join(repository.workspaceBaseDir, issue.identifier);
			mkdirSync(fallbackPath, { recursive: true });
			return {
				path: fallbackPath,
				isGitWorktree: false,
				resolvedBaseBranches: { [repository.id]: fallbackResolution },
			};
		}
	}

	/**
	 * Delete worktrees for a given issue identifier.
	 *
	 * Removes all git worktrees under the workspace directory for the issue,
	 * handling both single-repo and multi-repo layouts since the issue identifier
	 * directory is the root in both cases.
	 *
	 * If `options.repositories` is supplied, each repo's per-repo
	 * `cyrus-teardown.sh` (if present in its repo root) is invoked **before**
	 * the worktrees are removed, with `cwd` set to that repo's worktree
	 * subdirectory. A failure in one repo's teardown does not block the others
	 * or the final `rmSync`.
	 *
	 * @param issueIdentifier - The issue identifier (e.g., "DEF-123")
	 * @param options - Optional teardown wiring (see {@link DeleteWorktreeOptions})
	 */
	async deleteWorktree(
		issueIdentifier: string,
		options: DeleteWorktreeOptions = {},
	): Promise<void> {
		const workspacePath = join(
			getDefaultWorktreesDir(this.cyrusHome),
			issueIdentifier,
		);

		if (!existsSync(workspacePath)) {
			this.logger.info(
				`Worktree directory does not exist for ${issueIdentifier}, nothing to delete`,
			);
			return;
		}

		this.logger.info(
			`Deleting worktree directory for ${issueIdentifier} at ${workspacePath}`,
		);

		// Find all git worktrees that are within this workspace path.
		// In multi-repo layouts, there may be subdirectories that are each worktrees.
		const worktreePaths = this.findWorktreesUnderPath(workspacePath);

		// Run per-repo teardown scripts before any worktree is torn down.
		// Each repo's script runs with cwd set to its own worktree subdirectory.
		await this.runTeardownsForIssue({
			issueIdentifier,
			workspacePath,
			repositories: options.repositories,
		});

		// Collect parent repository paths so we can prune stale entries after deletion
		const parentRepoPaths = new Set<string>();

		for (const wtPath of worktreePaths) {
			try {
				this.logger.info(`Removing git worktree: ${wtPath}`);
				// Derive the main repository path from the worktree's .git file
				// so we can run the command from a valid git context.
				const mainRepoPath = this.getMainRepoFromWorktree(wtPath);
				if (mainRepoPath) {
					parentRepoPaths.add(mainRepoPath);
				}
				// Fall back to the worktree path itself (git reads its .git file to find the parent)
				const cwd = mainRepoPath ?? wtPath;
				execSync(`git worktree remove --force "${wtPath}"`, {
					cwd,
					stdio: "pipe",
					timeout: 30_000,
				});
			} catch (error) {
				this.logger.warn(
					`Failed to remove git worktree at ${wtPath}: ${(error as Error).message}`,
				);
				// Continue with directory deletion even if git worktree remove fails
			}
		}

		// Remove the entire workspace directory
		try {
			rmSync(workspacePath, { recursive: true, force: true });
			this.logger.info(`Deleted worktree directory for ${issueIdentifier}`);
		} catch (error) {
			this.logger.error(
				`Failed to delete worktree directory for ${issueIdentifier}: ${(error as Error).message}`,
			);
		}

		// Prune stale worktree entries from parent repositories.
		// If git worktree remove failed above, the filesystem directory was still deleted
		// by rmSync, leaving stale entries in git's internal tracking.
		for (const repoPath of parentRepoPaths) {
			try {
				execSync("git worktree prune", {
					cwd: repoPath,
					stdio: "pipe",
					timeout: 10_000,
				});
			} catch {
				// Best-effort: prune failure is not critical
			}
		}
	}

	/**
	 * Run per-repo teardown scripts for each repository whose worktree is about
	 * to be removed. Prefers the explicit `repositories` list passed by the
	 * caller (source-of-truth from the session manager); falls back to inferring
	 * the repo mapping from `worktreePaths` (filesystem-driven) — i.e. matches
	 * each worktree subdirectory to a configured `RepositoryConfig` by
	 * `repository.repositoryPath`.
	 *
	 * Each repo's teardown runs with `cwd` set to its own worktree subdirectory.
	 * Failures are isolated: one repo failing does not skip subsequent repos
	 * and does not block worktree deletion.
	 */
	private async runTeardownsForIssue(opts: {
		issueIdentifier: string;
		workspacePath: string;
		repositories?: RepositoryConfig[];
	}): Promise<void> {
		const { issueIdentifier, workspacePath, repositories } = opts;

		// Build the worktree cwd list. Prefer the explicit list from the caller.
		const targets: string[] = [];

		if (repositories && repositories.length > 0) {
			if (repositories.length === 1) {
				// Single-repo layout: workspace root IS the worktree.
				targets.push(workspacePath);
			} else {
				// Multi-repo layout: each repo's worktree is a named subdir.
				for (const repo of repositories) {
					targets.push(join(workspacePath, repo.name));
				}
			}
		}

		if (targets.length === 0) {
			// No repos provided — nothing to do. The filesystem-driven fallback
			// would require the caller to provide a repository registry, which
			// the EdgeWorker is the source of truth for. Without it we skip
			// teardown rather than guessing.
			return;
		}

		for (const workspacePath of targets) {
			try {
				await this.runRepoTeardownScript(workspacePath, issueIdentifier);
			} catch (error) {
				// runRepoTeardownScript already swallows execSync failures and
				// logs them; this catch is defensive against unexpected throws
				// (e.g. unreadable directory) so one bad repo cannot abort the loop.
				this.logger.error(
					`Unexpected error running teardown for ${workspacePath}: ${(error as Error).message}`,
				);
			}
		}
	}

	/**
	 * Find all git worktree paths that are located under a given directory.
	 * Checks the directory itself and recurses into non-worktree subdirectories
	 * up to depth 2 (handling `<ISSUE-ID>/`, `<ISSUE-ID>/<repo>/`,
	 * `<ISSUE-ID>/<sessionKey>/`, and `<ISSUE-ID>/<sessionKey>/<repo>/`).
	 */
	private findWorktreesUnderPath(dirPath: string, depth = 0): string[] {
		const worktrees: string[] = [];

		// Check if the directory itself is a git worktree
		if (this.isGitWorktree(dirPath)) {
			worktrees.push(dirPath);
			return worktrees;
		}

		if (depth >= 2) {
			return worktrees;
		}

		try {
			const entries = readdirSync(dirPath, { withFileTypes: true });
			for (const entry of entries) {
				if (entry.isDirectory()) {
					const subPath = join(dirPath, entry.name);
					worktrees.push(...this.findWorktreesUnderPath(subPath, depth + 1));
				}
			}
		} catch {
			// Directory listing failed, skip
		}

		return worktrees;
	}

	/**
	 * Check if a directory is a git worktree (has a .git file, not a .git directory).
	 */
	private isGitWorktree(dirPath: string): boolean {
		try {
			const gitPath = join(dirPath, ".git");
			if (!existsSync(gitPath)) {
				return false;
			}
			const stats = statSync(gitPath);
			// Worktrees have a .git file (not directory) that points to the main repo
			return stats.isFile();
		} catch {
			return false;
		}
	}

	/**
	 * Extract the main repository path from a worktree's .git file.
	 * Worktree .git files contain "gitdir: /path/to/main-repo/.git/worktrees/<name>".
	 * Returns the main repository directory, or null if it cannot be determined.
	 */
	private getMainRepoFromWorktree(worktreePath: string): string | null {
		try {
			const gitFilePath = join(worktreePath, ".git");
			if (!existsSync(gitFilePath)) return null;
			const stats = statSync(gitFilePath);
			if (!stats.isFile()) return null;

			const content = readFileSync(gitFilePath, "utf-8").trim();
			const match = content.match(/^gitdir:\s+(.+)$/);
			if (!match?.[1]) return null;

			// gitdir points to main-repo/.git/worktrees/<name>
			// Resolve to absolute path (may be relative), then go up 3 levels
			const gitDir = pathResolve(worktreePath, match[1]);
			const mainRepoDir = pathResolve(gitDir, "..", "..", "..");
			return existsSync(mainRepoDir) ? mainRepoDir : null;
		} catch {
			return null;
		}
	}

	/**
	 * Find and run a repository-specific setup script (cyrus-setup.sh/.ps1/.cmd/.bat)
	 */
	private async runRepoSetupScript(
		workspacePath: string,
		issue: Issue,
		repositoryName?: string,
		onRepoSetupHookEvent?: RepoSetupHookEventHandler,
	): Promise<void> {
		await this.runRepoHookScript({
			hook: "setup",
			workspacePath,
			env: {
				LINEAR_ISSUE_ID: issue.id,
				LINEAR_ISSUE_IDENTIFIER: issue.identifier,
				LINEAR_ISSUE_TITLE: issue.title || "",
			},
			timeoutMs: SETUP_TIMEOUT_MS,
			repositoryName,
			issueIdentifier: issue.identifier,
			onRepoSetupHookEvent,
		});
	}

	/**
	 * Find and run a repository-specific teardown script (cyrus-teardown.sh/.ps1/.cmd/.bat).
	 *
	 * Mirrors {@link runRepoSetupScript} but is invoked from {@link deleteWorktree}
	 * immediately before the worktree subdirectory is removed. Only
	 * `LINEAR_ISSUE_IDENTIFIER` is guaranteed in the teardown environment because
	 * the terminal-state message bus path does not carry the full Issue object.
	 */
	private async runRepoTeardownScript(
		workspacePath: string,
		issueIdentifier: string,
	): Promise<void> {
		await this.runRepoHookScript({
			hook: "teardown",
			workspacePath,
			env: {
				LINEAR_ISSUE_IDENTIFIER: issueIdentifier,
			},
			timeoutMs: TEARDOWN_TIMEOUT_MS,
		});
	}

	/**
	 * Shared discovery+dispatch for repo-scoped hook scripts (setup and teardown).
	 * Looks in `workspacePath` for `cyrus-<hook>.{sh,ps1,cmd,bat}` and runs the
	 * first compatible variant with `cwd` set to `workspacePath`.
	 */
	private async runRepoHookScript(opts: {
		hook: HookKind;
		workspacePath: string;
		env: Record<string, string>;
		timeoutMs: number;
		repositoryName?: string;
		issueIdentifier?: string;
		onRepoSetupHookEvent?: RepoSetupHookEventHandler;
	}): Promise<void> {
		const isWindows = process.platform === "win32";
		const candidates = [
			{ file: `cyrus-${opts.hook}.sh`, platform: "unix" as const },
			{ file: `cyrus-${opts.hook}.ps1`, platform: "windows" as const },
			{ file: `cyrus-${opts.hook}.cmd`, platform: "windows" as const },
			{ file: `cyrus-${opts.hook}.bat`, platform: "windows" as const },
		];

		const available = candidates.find((c) => {
			const scriptPath = join(opts.workspacePath, c.file);
			const isCompatible = isWindows
				? c.platform === "windows"
				: c.platform === "unix";
			return existsSync(scriptPath) && isCompatible;
		});

		// Windows fallback: try bash variant when no Windows-native script exists.
		const fallback =
			!available && isWindows
				? candidates.find((c) => {
						const scriptPath = join(opts.workspacePath, c.file);
						return c.platform === "unix" && existsSync(scriptPath);
					})
				: null;

		const scriptToRun = available || fallback;
		if (!scriptToRun) return;

		const scriptPath = join(opts.workspacePath, scriptToRun.file);
		await this.runHookScript({
			scriptPath,
			hook: opts.hook,
			originLabel: "repository",
			cwd: opts.workspacePath,
			env: opts.env,
			timeoutMs: opts.timeoutMs,
			repositoryName: opts.repositoryName,
			issueIdentifier: opts.issueIdentifier,
			onRepoSetupHookEvent: opts.onRepoSetupHookEvent,
		});
	}

	private async emitRepoSetupHookEvent(
		handler: RepoSetupHookEventHandler | undefined,
		event: Parameters<RepoSetupHookEventHandler>[0],
	): Promise<void> {
		if (!handler) return;
		try {
			await handler(event);
		} catch (error) {
			this.logger.warn(
				`Failed to post repository setup hook activity: ${(error as Error).message}`,
			);
		}
	}

	/**
	 * Run a hook script (setup or teardown) with proper error handling and logging.
	 * Failure is non-blocking — errors are logged and execution continues.
	 */
	private async runHookScript(opts: HookScriptOptions): Promise<void> {
		const {
			scriptPath,
			hook,
			originLabel,
			cwd,
			env,
			timeoutMs,
			repositoryName,
			issueIdentifier,
			onRepoSetupHookEvent,
		} = opts;

		// Expand ~ to home directory
		const expandedPath = scriptPath.replace(/^~/, homedir());
		const labelTitle = `${originLabel.charAt(0).toUpperCase()}${originLabel.slice(1)} ${hook}`;
		const scriptName = basename(expandedPath);
		const shouldPostRepoSetupActivity = Boolean(
			originLabel === "repository" &&
				hook === "setup" &&
				issueIdentifier &&
				onRepoSetupHookEvent,
		);
		const startedAt = Date.now();

		if (!existsSync(expandedPath)) {
			this.logger.warn(`⚠️  ${labelTitle} script not found: ${scriptPath}`);
			return;
		}

		const runsThroughInterpreter =
			expandedPath.endsWith(".sh") || expandedPath.endsWith(".ps1");

		// Preserve legacy permission checks outside the Linear-visible repo setup
		// path. For visible repo setup hooks, interpreter-run scripts do not need
		// the executable bit because we invoke them as `bash script`.
		if (
			process.platform !== "win32" &&
			(!shouldPostRepoSetupActivity || !runsThroughInterpreter)
		) {
			try {
				const stats = statSync(expandedPath);
				if (!(stats.mode & 0o100)) {
					this.logger.warn(
						`⚠️  ${labelTitle} script is not executable: ${scriptPath}`,
					);
					this.logger.warn(`   Run: chmod +x "${expandedPath}"`);
					if (shouldPostRepoSetupActivity) {
						await this.emitRepoSetupHookEvent(onRepoSetupHookEvent, {
							status: "failed",
							issueIdentifier: issueIdentifier!,
							scriptName,
							repositoryName,
							durationMs: Date.now() - startedAt,
							errorMessage: "Repository setup hook is not executable",
							stderrTail:
								"Make cyrus-setup.sh executable in the repository and commit the executable bit: git update-index --chmod=+x cyrus-setup.sh",
							truncated: false,
						});
					}
					return;
				}
			} catch (error) {
				this.logger.warn(
					`⚠️  Cannot check permissions for ${labelTitle.toLowerCase()} script: ${(error as Error).message}`,
				);
				return;
			}
		}

		this.logger.info(
			`ℹ️  Running ${labelTitle.toLowerCase()} script: ${scriptName}`,
		);

		if (shouldPostRepoSetupActivity) {
			await this.emitRepoSetupHookEvent(onRepoSetupHookEvent, {
				status: "started",
				issueIdentifier: issueIdentifier!,
				scriptName,
				repositoryName,
			});
		}

		try {
			if (!shouldPostRepoSetupActivity) {
				this.runHookScriptInherited({
					scriptPath,
					expandedPath,
					cwd,
					env,
					timeoutMs,
				});

				this.logger.info(`✅ ${labelTitle} script completed successfully`);
				return;
			}

			let command: string;
			let args: string[];
			let shell = false;
			const isWindows = process.platform === "win32";
			if (scriptPath.endsWith(".ps1")) {
				command = "powershell";
				args = ["-ExecutionPolicy", "Bypass", "-File", expandedPath];
			} else if (scriptPath.endsWith(".cmd") || scriptPath.endsWith(".bat")) {
				command = expandedPath;
				args = [];
				shell = true;
			} else if (isWindows) {
				command = "bash";
				args = [expandedPath];
			} else {
				command = "bash";
				args = [expandedPath];
			}

			const stdoutCollector = new HookOutputCollector();
			const stderrCollector = new HookOutputCollector();
			await new Promise<void>((resolve, reject) => {
				const child = spawn(command, args, {
					cwd,
					env: {
						...process.env,
						...env,
					},
					shell,
				});
				let timedOut = false;
				const timeout = setTimeout(() => {
					timedOut = true;
					child.kill("SIGTERM");
				}, timeoutMs);

				child.stdout?.on("data", (chunk: Buffer) => {
					stdoutCollector.append(chunk);
					process.stdout.write(chunk);
				});
				child.stderr?.on("data", (chunk: Buffer) => {
					stderrCollector.append(chunk);
					process.stderr.write(chunk);
				});
				child.on("error", (error) => {
					clearTimeout(timeout);
					(error as NodeExecError).message = error.message;
					reject(error);
				});
				child.on("close", (code, signal) => {
					clearTimeout(timeout);
					if (code === 0) {
						resolve();
						return;
					}
					const error = new Error(
						timedOut
							? "Script execution timed out"
							: `Script exited with code ${code ?? "unknown"}${signal ? ` (${signal})` : ""}`,
					) as Error &
						NodeExecError & { stdoutTail?: string; stderrTail?: string };
					error.code = code === null ? undefined : code;
					error.signal = timedOut ? "SIGTERM" : (signal ?? undefined);
					const stdoutTail = stdoutCollector.tail({ cwd, env });
					const stderrTail = stderrCollector.tail({ cwd, env });
					error.stdoutTail = stdoutTail.text;
					error.stderrTail = stderrTail.text;
					(
						error as typeof error & { outputTruncated?: boolean }
					).outputTruncated = stdoutTail.truncated || stderrTail.truncated;
					reject(error);
				});
			});

			this.logger.info(`✅ ${labelTitle} script completed successfully`);
			if (shouldPostRepoSetupActivity) {
				await this.emitRepoSetupHookEvent(onRepoSetupHookEvent, {
					status: "succeeded",
					issueIdentifier: issueIdentifier!,
					scriptName,
					repositoryName,
					durationMs: Date.now() - startedAt,
				});
			}
		} catch (error) {
			const timeoutMinutes = Math.round(timeoutMs / 60_000);
			const isTimeout = isNodeExecError(error) && error.signal === "SIGTERM";
			const errorMessage = isTimeout
				? `Script execution timed out (exceeded ${timeoutMinutes} minute${timeoutMinutes === 1 ? "" : "s"})`
				: error instanceof Error
					? error.message
					: String(error);

			this.logger.error(`❌ ${labelTitle} script failed: ${errorMessage}`);
			this.logger.info(`   Continuing despite ${hook} script failure...`);
			if (shouldPostRepoSetupActivity) {
				const nodeError = error as NodeExecError & {
					stdoutTail?: unknown;
					stderrTail?: unknown;
					outputTruncated?: unknown;
				};
				const stdoutTail =
					typeof nodeError.stdoutTail === "string"
						? nodeError.stdoutTail
						: undefined;
				const stderrTail =
					typeof nodeError.stderrTail === "string"
						? nodeError.stderrTail
						: undefined;
				await this.emitRepoSetupHookEvent(onRepoSetupHookEvent, {
					status: "failed",
					issueIdentifier: issueIdentifier!,
					scriptName,
					repositoryName,
					durationMs: Date.now() - startedAt,
					exitCode:
						typeof nodeError.code === "number" ? nodeError.code : undefined,
					signal: nodeError.signal,
					errorMessage: redactHookOutput(errorMessage, { cwd, env }),
					stdoutTail,
					stderrTail,
					truncated: nodeError.outputTruncated === true,
				});
			}
		}
	}

	private runHookScriptInherited(opts: {
		scriptPath: string;
		expandedPath: string;
		cwd: string;
		env: Record<string, string>;
		timeoutMs: number;
	}): void {
		const { scriptPath, expandedPath, cwd, env, timeoutMs } = opts;
		let command: string;
		const isWindows = process.platform === "win32";
		if (scriptPath.endsWith(".ps1")) {
			command = `powershell -ExecutionPolicy Bypass -File "${expandedPath}"`;
		} else if (scriptPath.endsWith(".cmd") || scriptPath.endsWith(".bat")) {
			command = `"${expandedPath}"`;
		} else if (isWindows) {
			command = `bash "${expandedPath}"`;
		} else {
			command = `bash "${expandedPath}"`;
		}

		execSync(command, {
			cwd,
			stdio: "inherit",
			env: {
				...process.env,
				...env,
			},
			timeout: timeoutMs,
		});
	}

	/**
	 * Find and run a global setup script (path resolved from EdgeConfig).
	 * Kept as a thin wrapper to preserve the existing call sites.
	 */
	private async runSetupScript(
		scriptPath: string,
		scriptType: "global" | "repository",
		workspacePath: string,
		issue: Issue,
	): Promise<void> {
		await this.runHookScript({
			scriptPath,
			hook: "setup",
			originLabel: scriptType,
			cwd: workspacePath,
			env: {
				LINEAR_ISSUE_ID: issue.id,
				LINEAR_ISSUE_IDENTIFIER: issue.identifier,
				LINEAR_ISSUE_TITLE: issue.title || "",
			},
			timeoutMs: SETUP_TIMEOUT_MS,
		});
	}
}

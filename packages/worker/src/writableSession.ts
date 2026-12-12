import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
	ILogger,
	Issue,
	OpenedPullRequest,
	RepositoryConfig,
	SessionCheckout,
	Workspace,
} from "jingbong-shared";
import { replyRules } from "./comment-mode/skills.js";
import { errorMessage, type SkillRequest } from "./comment-mode/types.js";

const execFileP = promisify(execFile);

const run = (
	cmd: string,
	args: string[],
	opts: { env?: NodeJS.ProcessEnv; timeout?: number } = {},
) => execFileP(cmd, args, { maxBuffer: 64 * 1024 * 1024, ...opts });

const git = async (
	dir: string,
	args: string[],
	opts?: { env?: NodeJS.ProcessEnv; timeout?: number },
) => (await run("git", ["-C", dir, ...args], opts)).stdout.trim();

export interface GitHubAppTokenProviderLike {
	getToken(): Promise<string>;
	getTokenForRepo(slug: string): Promise<string>;
}

/** The agent's final message for a build run: what it did, for Linear and each PR. */
export interface BuildReport {
	summary?: string;
	assumptions?: string[];
	repos?: Record<
		string,
		{
			title?: string;
			summary?: string;
			assumptions?: string[];
			testing?: string;
			checksPassed?: boolean;
			failures?: string;
		}
	>;
}

/** GitHub repository metadata needed for publishing writable session changes. */
export interface RepoGitHubMetadata {
	repo: RepositoryConfig;
	slug: string;
	isPublic: boolean;
}

/** The JSON object in the agent's final message, or null if there isn't one. */
export function parseBuildReport(text: string | null): BuildReport | null {
	const raw = String(text || "");
	const start = raw.indexOf("{");
	const end = raw.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	try {
		const report = JSON.parse(raw.slice(start, end + 1));
		return report && typeof report === "object"
			? (report as BuildReport)
			: null;
	} catch {
		return null;
	}
}

/**
 * The branch stem for an issue: Linear's suggested branch name with its user
 * prefix swapped for "jingbong/" (falling back to the identifier).
 */
export function buildBranchStem(
	branchName: string | null | undefined,
	identifier: string,
): string {
	const linearName = String(branchName || "")
		.split("/")
		.pop()!
		.replace(/[^A-Za-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return `jingbong/${linearName || identifier}`;
}

/**
 * Text for a public repository with every line that names a private
 * repository removed.
 */
export function scrubPrivateMentions(
	text: string,
	privateNames: string[],
): { text: string; scrubbed: number } {
	const lines = String(text || "").split("\n");
	const kept = lines.filter((l) => !mentionsAny(l, privateNames));
	return { text: kept.join("\n"), scrubbed: lines.length - kept.length };
}

export function mentionsAny(line: string, names: string[]): boolean {
	const lower = line.toLowerCase();
	return names.some((n) => lower.includes(n.toLowerCase()));
}

/** Extract the numeric PR number from a GitHub pull request URL. */
export function parsePrNumberFromUrl(url: string): number | null {
	const match = /\/pull\/(\d+)(?:\/|$)/.exec(url.trim());
	if (!match?.[1]) return null;
	const n = Number.parseInt(match[1], 10);
	return Number.isFinite(n) && n > 0 ? n : null;
}

/** Canonical lowercase lookup key for `prToSession` persistence. */
export function normalizePrKey(slug: string, prNumber: number): string {
	return `${slug.trim().toLowerCase()}#${prNumber}`;
}

/** Extract `owner/repo` from a GitHub remote URL, or null. */
export function parseGitHubSlugFromRemote(remoteUrl: string): string | null {
	return (
		/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(remoteUrl.trim())?.[1] ??
		null
	);
}

/**
 * Build an env override map that blanks out Cyrus's `.env` keys and any secret
 * environment variables (`TOKEN`, `SECRET`, `PASSWORD`, `PRIVATE`, `API_KEY`,
 * `CREDENTIAL`) so a sandboxed writable agent's shell cannot read them.
 */
export async function buildHiddenEnv(
	jingbongHome: string,
	sourceEnv: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, string>> {
	const hiddenEnv: Record<string, string> = {};
	const envNames = await readFile(join(jingbongHome, ".env"), "utf8")
		.then((t) =>
			[...t.matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/gm)].map(
				(m) => m[1]!,
			),
		)
		.catch(() => [] as string[]);
	const envNameSet = new Set(envNames);
	for (const name of [...envNames, ...Object.keys(sourceEnv)]) {
		if (
			envNameSet.has(name) ||
			/TOKEN|SECRET|PASSWORD|PRIVATE|API_KEY|CREDENTIAL/i.test(name)
		) {
			hiddenEnv[name] = "";
		}
	}
	return hiddenEnv;
}

/**
 * Mint a GitHub App installation token and build a process env configured for
 * both `gh` (`GH_TOKEN`) and HTTPS `git` push/fetch without placing tokens in
 * argv or git config.
 */
export async function buildGitHubAppEnv(
	tokenProvider: GitHubAppTokenProviderLike,
	slug?: string,
): Promise<NodeJS.ProcessEnv> {
	let token: string;
	try {
		token = slug
			? await tokenProvider.getTokenForRepo(slug)
			: await tokenProvider.getToken();
	} catch (error) {
		throw new Error(`couldn't get a GitHub App token: ${errorMessage(error)}`);
	}
	return {
		...process.env,
		GH_TOKEN: token,
		JINGBONG_GH_APP_TOKEN: token,
		GIT_TERMINAL_PROMPT: "0",
		GIT_CONFIG_COUNT: "2",
		GIT_CONFIG_KEY_0: "credential.https://github.com.helper",
		GIT_CONFIG_VALUE_0: "",
		GIT_CONFIG_KEY_1: "credential.https://github.com.helper",
		GIT_CONFIG_VALUE_1:
			'!f() { echo username=x-access-token; echo "password=$JINGBONG_GH_APP_TOKEN"; }; f',
	};
}

/**
 * Resolve the GitHub App bot's git commit author name and noreply email.
 */
export async function resolveGitHubAppBotAuthor(
	tokenProvider: GitHubAppTokenProviderLike,
): Promise<{ name: string; email: string }> {
	const botUsername = process.env.GITHUB_BOT_USERNAME;
	if (!botUsername) {
		throw new Error("GITHUB_BOT_USERNAME is not set");
	}
	const botLogin = `${botUsername}[bot]`;
	const bot = JSON.parse(
		(
			await run("gh", ["api", `/users/${encodeURIComponent(botLogin)}`], {
				env: await buildGitHubAppEnv(tokenProvider),
			})
		).stdout,
	) as { login: string; id: number };
	return {
		name: bot.login,
		email: `${bot.id}+${bot.login}@users.noreply.github.com`,
	};
}

/**
 * Resolve each repository's GitHub `owner/repo` slug and public/private
 * visibility using the GitHub App installation token.
 */
export async function inspectReposGitHubMetadata(
	repos: RepositoryConfig[],
	tokenProvider: GitHubAppTokenProviderLike,
): Promise<RepoGitHubMetadata[]> {
	const results: RepoGitHubMetadata[] = [];
	for (const repo of repos) {
		const remote = await git(repo.repositoryPath, [
			"remote",
			"get-url",
			"origin",
		]);
		const slug = parseGitHubSlugFromRemote(remote);
		if (!slug) {
			throw new Error(
				`${repo.name}: origin ${remote} is not a GitHub repository`,
			);
		}
		const { visibility } = JSON.parse(
			(
				await run("gh", ["repo", "view", slug, "--json", "visibility"], {
					env: await buildGitHubAppEnv(tokenProvider, slug),
				})
			).stdout,
		) as { visibility: string };
		results.push({
			repo,
			slug,
			isPublic: visibility === "PUBLIC",
		});
	}
	return results;
}

/**
 * Build the initial prompt for the `build` skill, matching single-repo vs
 * multi-repo `createSessionCheckout` layout and enforcing public/private
 * non-mention rules and the structured JSON final report.
 */
export function buildBuildSkillPrompt({
	issue,
	skill,
	repos,
	checkout,
	metadata,
}: {
	issue: Issue;
	skill: SkillRequest;
	repos: RepositoryConfig[];
	checkout: SessionCheckout;
	metadata: RepoGitHubMetadata[];
}): string {
	if (checkout.mode !== "writable") {
		throw new Error("buildBuildSkillPrompt requires a writable checkout");
	}
	const metaByRepoId = new Map(metadata.map((m) => [m.repo.id, m]));
	const firstRec = checkout.repos[repos[0]!.id]!;
	const branch = firstRec.branch;
	const publicRepos = metadata.filter((m) => m.isPublic);
	const privateRepos = metadata.filter((m) => !m.isPublic);

	const checkoutLines =
		repos.length === 1
			? (() => {
					const repo = repos[0]!;
					const rec = checkout.repos[repo.id]!;
					const meta = metaByRepoId.get(repo.id);
					const slugText = meta
						? `github.com/${meta.slug} (${meta.isPublic ? "PUBLIC" : "private"})`
						: repo.name;
					return [
						`The current directory holds a checkout of ${repo.name} (${slugText}) on a new branch \`${rec.branch}\`, at ${rec.baseBranch} commit ${rec.startCommit}.`,
					];
				})()
			: [
					`The current directory holds a checkout of each of the issue's repositories, one subfolder each, all on a new branch \`${branch}\`:`,
					...repos.map((repo) => {
						const rec = checkout.repos[repo.id]!;
						const meta = metaByRepoId.get(repo.id);
						const slugText = meta
							? `github.com/${meta.slug} (${meta.isPublic ? "PUBLIC" : "private"})`
							: repo.name;
						return `- ${repo.name}/: ${slugText}, at ${rec.baseBranch} commit ${rec.startCommit}`;
					}),
				];

	return [
		`You are Jingbong, implementing Linear issue ${issue.identifier}.`,
		"",
		...checkoutLines,
		"",
		"<task>",
		"- Implement the issue as its description says, using the requester's guidance below. Decide which repositories need changes; leave the others untouched.",
		"- Follow each repository's own conventions and instructions (AGENTS.md, CLAUDE.md, CONTRIBUTING.md, README).",
		"- Where the description is unclear or leaves something open, make a reasonable choice, carry on, and list it as an assumption. Don't stop to ask.",
		"- In each repository you changed, run its tests, lint/typecheck and build (whatever it has). Install dependencies first if they are needed, with the lockfile's tool (for example `pnpm install --frozen-lockfile`, `npm ci`). Fix what fails. If something still fails, or could not be run, report it.",
		"- Do not commit, push, create or switch branches, or change git config. Leave your changes in the working tree; Jingbong commits them and opens one pull request per changed repository.",
		...(publicRepos.length > 0 && privateRepos.length > 0
			? [
					`- PUBLIC repositories (${publicRepos.map((c) => c.repo.name).join(", ")}) are visible to anyone. Nothing written into them — code, comments, docs, tests — and nothing you write for their entries below may mention the private repositories (${privateRepos.map((c) => c.repo.name).join(", ")}): not their names, URLs, paths or contents.`,
				]
			: []),
		"</task>",
		"",
		replyRules(),
		"",
		`<skill name="${skill.name}">`,
		skill.text,
		"</skill>",
		"",
		"<requester_guidance>",
		skill.args || "(none)",
		"</requester_guidance>",
		"",
		"<issue>",
		`# ${issue.identifier}: ${issue.title}`,
		"",
		(issue.description || "").trim() || "(no description)",
		"</issue>",
		"",
		"<final_message>",
		"When you are done, your final message must be only this JSON object (no other text, no code fence):",
		"{",
		'  "summary": "markdown: what you did overall, for the reply on the Linear issue",',
		'  "assumptions": ["each choice you made where the issue was unclear"],',
		'  "repos": {',
		'    "<repository folder name, only for repositories you changed>": {',
		'      "title": "commit subject line, imperative, under 72 characters",',
		'      "summary": "markdown: the changes in this repository, for its pull request",',
		'      "assumptions": ["the assumptions that concern this repository"],',
		'      "testing": "markdown: what you ran (tests, lint, build) and the results",',
		'      "checksPassed": true,',
		'      "failures": "markdown: what still fails or could not be run, and why; empty when checksPassed"',
		"    }",
		"  }",
		"}",
		"If you changed nothing, use an empty repos object and explain why in summary.",
		"</final_message>",
	].join("\n");
}

export interface PublishedPrResult {
	repoId: string;
	repoName: string;
	slug: string;
	branch: string;
	commit: string;
	url: string;
	prNumber: number | null;
	isPublic: boolean;
	draft: boolean;
	created: boolean;
	failures: string;
}

export interface PublishWritableChangesInput {
	issue: {
		identifier: string;
		title: string;
		url?: string;
	};
	repositories: RepositoryConfig[];
	workspace: Workspace;
	checkout: Extract<SessionCheckout, { mode: "writable" }>;
	tokenProvider: GitHubAppTokenProviderLike;
	existingPrs?: Record<string, OpenedPullRequest>;
	/** Structured JSON report from an initial `build` turn, if available. */
	report?: BuildReport | null;
	/** Fallback commit message subject when `report` does not specify one. */
	defaultCommitSubject?: string;
	/** Whether to open new PRs for changed repos that don't have one yet (default true). */
	createPrs?: boolean;
	/** Pre-resolved GitHub metadata (skips redundant `gh repo view` calls when available). */
	metadata?: RepoGitHubMetadata[];
	logger?: ILogger;
}

export interface PublishWritableChangesResult {
	branch: string;
	prs: PublishedPrResult[];
	unchangedRepos: string[];
	warnings: string[];
	/** Newly created or updated PR records keyed by repositoryId. */
	openedPrs: Record<string, OpenedPullRequest>;
}

/**
 * Error thrown when publishing fails after one or more local commits were
 * created but not yet pushed to `origin`.
 */
export class WritablePublishError extends Error {
	constructor(
		message: string,
		public readonly branch: string,
		public readonly unpushedRepos: string[],
	) {
		super(message);
		this.name = "WritablePublishError";
	}
}

function formatBulletList(items: unknown): string {
	return (Array.isArray(items) ? items : [])
		.filter(Boolean)
		.map((a) => `- ${a}`)
		.join("\n");
}

/**
 * Commit any working-tree changes across a writable session's repositories as
 * the GitHub App bot, scrub private-repo mentions from public repos' commit
 * messages and PRs, push the session branch(es) to `origin`, and open (or
 * update) pull requests.
 *
 * Used for both initial `build` runs and follow-up turns on writable sessions
 * (Linear thread replies and GitHub PR mentions).
 */
export async function publishWritableSessionChanges(
	input: PublishWritableChangesInput,
): Promise<PublishWritableChangesResult> {
	const {
		issue,
		repositories,
		workspace,
		checkout,
		tokenProvider,
		existingPrs = {},
		report,
		defaultCommitSubject,
		createPrs = true,
	} = input;

	const author = await resolveGitHubAppBotAuthor(tokenProvider);
	const metadata =
		input.metadata ??
		(await inspectReposGitHubMetadata(repositories, tokenProvider));
	const metaByRepoId = new Map(metadata.map((m) => [m.repo.id, m]));
	const privateNames = metadata
		.filter((m) => !m.isPublic)
		.flatMap((m) => [m.repo.name, m.slug]);

	const scrub = (isPublic: boolean, text: string) =>
		isPublic ? scrubPrivateMentions(text, privateNames) : { text, scrubbed: 0 };

	interface RepoWork {
		repo: RepositoryConfig;
		dir: string;
		baseBranch: string;
		branch: string;
		startCommit: string;
		slug: string;
		isPublic: boolean;
		commit?: string;
		pushed?: boolean;
		entry?: NonNullable<BuildReport["repos"]>[string];
	}

	const works: RepoWork[] = repositories.map((repo) => {
		const rec = checkout.repos[repo.id];
		if (!rec) {
			throw new Error(
				`Writable checkout is missing repository "${repo.id}" (${repo.name})`,
			);
		}
		const meta = metaByRepoId.get(repo.id);
		if (!meta) {
			throw new Error(`Missing GitHub metadata for repository "${repo.name}"`);
		}
		const dir =
			repositories.length === 1
				? workspace.path
				: (workspace.repoPaths?.[repo.id] ?? join(workspace.path, repo.name));
		return {
			repo,
			dir,
			baseBranch: rec.baseBranch,
			branch: rec.branch,
			startCommit: rec.startCommit,
			slug: meta.slug,
			isPublic: meta.isPublic,
		};
	});

	const primaryBranch = works[0]?.branch ?? "";
	const warnings: string[] = [];
	const changed: RepoWork[] = [];
	const openedPrs: Record<string, OpenedPullRequest> = { ...existingPrs };

	try {
		for (const w of works) {
			await git(w.dir, ["add", "-A"]);
			const tree = await git(w.dir, ["write-tree"]);
			const headCommit = await git(w.dir, ["rev-parse", "HEAD"]);
			const headTree = await git(w.dir, ["rev-parse", "HEAD^{tree}"]);
			if (tree === headTree) {
				continue;
			}

			w.entry = report?.repos?.[w.repo.name] ?? {};
			const rawSubject = String(
				w.entry.title ||
					defaultCommitSubject ||
					`Implement ${issue.identifier}: ${issue.title}`,
			)
				.split("\n")[0]!
				.trim()
				.slice(0, 100);
			const title = scrub(w.isPublic, rawSubject);
			const message = `${title.text || `Update ${issue.identifier}`}\n\nLinear: ${issue.identifier}\n`;
			const env = {
				...process.env,
				GIT_AUTHOR_NAME: author.name,
				GIT_AUTHOR_EMAIL: author.email,
				GIT_COMMITTER_NAME: author.name,
				GIT_COMMITTER_EMAIL: author.email,
			};
			w.commit = (
				await run(
					"git",
					["-C", w.dir, "commit-tree", tree, "-p", headCommit, "-m", message],
					{ env },
				)
			).stdout.trim();
			await git(w.dir, ["update-ref", `refs/heads/${w.branch}`, w.commit]);

			if (w.isPublic && privateNames.length > 0) {
				const diff = await git(w.dir, ["diff", headCommit, w.commit]);
				const leaks = diff
					.split("\n")
					.filter(
						(l) => l.startsWith("+") && mentionsAny(l, privateNames),
					).length;
				if (leaks > 0) {
					warnings.push(
						`⚠️ The ${w.repo.name} changes add ${leaks} line(s) that mention a private repository. Check the PR before merging.`,
					);
				}
			}
			changed.push(w);
		}

		// Public PRs first, so private ones can link to them; public PRs never link to private ones
		changed.sort((a, b) => Number(b.isPublic) - Number(a.isPublic));

		const prs: PublishedPrResult[] = [];
		for (const w of changed) {
			await git(
				w.repo.repositoryPath,
				["push", "origin", `${w.commit}:refs/heads/${w.branch}`],
				{
					timeout: 180_000,
					env: await buildGitHubAppEnv(tokenProvider, w.slug),
				},
			);
			w.pushed = true;

			const existing = openedPrs[w.repo.id];
			if (existing) {
				prs.push({
					repoId: w.repo.id,
					repoName: w.repo.name,
					slug: w.slug,
					branch: w.branch,
					commit: w.commit!,
					url: existing.url,
					prNumber: existing.prNumber,
					isPublic: w.isPublic,
					draft: false,
					created: false,
					failures: "",
				});
				continue;
			}

			if (!createPrs) {
				prs.push({
					repoId: w.repo.id,
					repoName: w.repo.name,
					slug: w.slug,
					branch: w.branch,
					commit: w.commit!,
					url: "",
					prNumber: null,
					isPublic: w.isPublic,
					draft: false,
					created: false,
					failures: "",
				});
				continue;
			}

			const e = w.entry ?? {};
			const draft = report ? e.checksPassed !== true : false;
			const related = prs
				.filter((p) => p.url && (p.isPublic || !w.isPublic))
				.map((p) => `- ${p.url}`);
			const sections = [
				`## Summary\n\n${String(e.summary || "").trim() || `Implements ${issue.identifier}.`}`,
				formatBulletList(e.assumptions) &&
					`## Assumptions\n\n${formatBulletList(e.assumptions)}`,
				`## Testing\n\n${String(e.testing || "").trim() || "(not reported)"}`,
				draft &&
					`## ⚠️ Checks not passing\n\n${String(e.failures || "").trim() || "The agent did not report its checks as passing."}`,
				related.length > 0 &&
					`## Related pull requests\n\n${related.join("\n")}`,
				issue.url
					? `Linear: [${issue.identifier}](${issue.url})`
					: `Linear: ${issue.identifier}`,
			]
				.filter(Boolean)
				.join("\n\n");

			const body = scrub(w.isPublic, sections);
			const title = scrub(w.isPublic, issue.title);
			if (body.scrubbed + title.scrubbed > 0) {
				warnings.push(
					`Removed ${body.scrubbed + title.scrubbed} line(s) mentioning a private repository from the ${w.repo.name} PR.`,
				);
			}

			const args = [
				"pr",
				"create",
				"--repo",
				w.slug,
				"--base",
				w.baseBranch,
				"--head",
				w.branch,
				"--title",
				title.text.trim() || issue.identifier,
				"--body-file",
				"-",
			];
			if (draft) args.push("--draft");
			const prEnv = await buildGitHubAppEnv(tokenProvider, w.slug);
			const url = await new Promise<string>((resolve, reject) => {
				const child = execFile(
					"gh",
					args,
					{ env: prEnv },
					(error, stdout, stderr) =>
						error
							? reject(new Error(stderr || error.message))
							: resolve(stdout.trim().split("\n").pop() ?? ""),
				);
				child.stdin?.end(body.text);
			});
			const prNumber = parsePrNumberFromUrl(url);
			if (prNumber !== null) {
				openedPrs[w.repo.id] = { slug: w.slug, prNumber, url };
			}
			prs.push({
				repoId: w.repo.id,
				repoName: w.repo.name,
				slug: w.slug,
				branch: w.branch,
				commit: w.commit!,
				url,
				prNumber,
				isPublic: w.isPublic,
				draft,
				created: true,
				failures: draft ? String(e.failures || "").trim() : "",
			});
		}

		const changedIds = new Set(changed.map((c) => c.repo.id));
		const unchangedRepos = works
			.filter((w) => !changedIds.has(w.repo.id))
			.map((w) => w.repo.name);

		return {
			branch: primaryBranch,
			prs,
			unchangedRepos,
			warnings,
			openedPrs,
		};
	} catch (error) {
		const unpushed = works
			.filter((w) => w.commit && !w.pushed)
			.map((w) => w.repo.name);
		if (unpushed.length > 0) {
			throw new WritablePublishError(
				errorMessage(error),
				primaryBranch,
				unpushed,
			);
		}
		throw error;
	}
}

/**
 * Format the Linear reply body for an initial `build` session run (without the
 * `commit · session · model` header, which CommentThreadActivitySink prepends).
 */
export function formatBuildReply(
	report: BuildReport,
	published: PublishWritableChangesResult,
): string {
	const out = [
		published.prs.length > 0
			? `**Branch:** \`${published.branch}\`\n\n${published.prs.map((p) => `- ${p.repoName}: ${p.url}${p.draft ? " (draft: checks not passing)" : ""}`).join("\n")}`
			: "**No changes made**, so no branch was pushed and no PR opened.",
		String(report.summary || "").trim(),
		formatBulletList(report.assumptions) &&
			`**Assumptions**\n${formatBulletList(report.assumptions)}`,
		...published.prs
			.filter((p) => p.draft)
			.map(
				(p) =>
					`**${p.repoName} checks not passing**\n${p.failures || "(not reported)"}`,
			),
		published.prs.length > 0 &&
			published.unchangedRepos.length > 0 &&
			`Unchanged: ${published.unchangedRepos.join(", ")}.`,
		...published.warnings,
	].filter(Boolean);
	return out.join("\n\n");
}

/**
 * Format the reply body for a follow-up turn on a writable session (Linear
 * thread reply or GitHub PR turn), combining the agent's text response with any
 * newly pushed commit/PR links and public-repo warnings.
 */
export function formatWritableFollowUpReply(
	agentResponse: string | undefined,
	published: PublishWritableChangesResult,
): string {
	const sections: string[] = [];
	if (published.prs.length > 0) {
		const lines = published.prs.map((p) => {
			const sha = `\`${p.commit.slice(0, 7)}\``;
			if (p.created && p.url) {
				return `- ${p.repoName}: pushed ${sha} and opened ${p.url}`;
			}
			if (p.url) {
				return `- ${p.repoName}: pushed ${sha} to ${p.url}`;
			}
			return `- ${p.repoName}: pushed ${sha} to \`${p.branch}\``;
		});
		sections.push(
			`**Updated \`${published.branch}\`:**\n\n${lines.join("\n")}`,
		);
	}
	if (agentResponse?.trim()) {
		sections.push(agentResponse.trim());
	}
	sections.push(...published.warnings);
	return sections.join("\n\n");
}
